import Accelerate
import Foundation

/// Converts one Float32 capture stream to 16 kHz mono signed 16-bit little-endian PCM.
/// Feed complete frames serially, then append the bytes returned by `finish()`.
final class Resampler {
    enum InputError: Error {
        case invalidSampleRate
        case invalidChannelCount
        case incompleteFrames
        case finished
    }

    private static let outputRate = 16_000.0
    private static let phaseCount = 256
    private static let filterHalfWidth = 32.0
    private static let compactThreshold = 4096

    private let sampleRate: Double
    private let channels: Int
    private let radius: Int
    private let kernelLength: Int
    private let kernels: [[Float]]
    private var buffer: [Float] = []
    private var bufferStart = 0
    private var firstSample: Float = 0
    private var lastSample: Float = 0
    private var inputCount = 0
    private var outputCount = 0
    private var isFinished = false

    init(sampleRate: Double, channels: Int) throws {
        guard channels == 1 || channels == 2 else { throw InputError.invalidChannelCount }
        let scale = max(1, sampleRate / Self.outputRate)
        guard sampleRate.isFinite, sampleRate >= 1,
              let filterRadius = Int(exactly: ceil(Self.filterHalfWidth * scale)),
              filterRadius < Int.max / (2 * (Self.phaseCount + 1)) else {
            throw InputError.invalidSampleRate
        }

        self.sampleRate = sampleRate
        self.channels = channels
        radius = sampleRate == Self.outputRate ? 0 : filterRadius
        kernelLength = 2 * radius + 1
        kernels = radius == 0 ? [[1]] : Self.makeKernels(radius: radius, scale: scale)
        buffer.reserveCapacity(max(Self.compactThreshold * 2, kernelLength * 4))
    }

    func process(interleaved samples: [Float]) throws -> Data {
        guard !isFinished else { throw InputError.finished }
        guard samples.count.isMultiple(of: channels) else { throw InputError.incompleteFrames }
        let frameCount = samples.count / channels
        guard frameCount > 0 else { return Data() }

        let oldCount = buffer.count
        buffer.reserveCapacity(oldCount + frameCount)
        if channels == 1 {
            for sample in samples {
                appendMono(sample.isFinite ? sample : 0)
            }
        } else {
            var index = 0
            while index < samples.count {
                appendMono(Self.average(samples[index], samples[index + 1]))
                index += 2
            }
        }
        return drainAvailable()
    }

    func process(planar samples: [[Float]]) throws -> Data {
        guard !isFinished else { throw InputError.finished }
        guard samples.count == channels, let left = samples.first else {
            throw InputError.invalidChannelCount
        }
        if channels == 1 {
            return try process(interleaved: left)
        }
        let right = samples[1]
        guard left.count == right.count else { throw InputError.incompleteFrames }
        guard !left.isEmpty else { return Data() }

        buffer.reserveCapacity(buffer.count + left.count)
        for index in 0..<left.count {
            appendMono(Self.average(left[index], right[index]))
        }
        return drainAvailable()
    }

    /// Emits the remaining samples using the final input value as FIR padding.
    /// The complete stream contains floor(input frames × 16000 / input rate) samples.
    func finish() -> Data {
        guard !isFinished else { return Data() }
        isFinished = true

        let total = Int(floor(Double(inputCount) * Self.outputRate / sampleRate))
        let remaining = max(0, total - outputCount)
        guard remaining > 0 else { return Data() }

        var pcmSamples = [Int16]()
        pcmSamples.reserveCapacity(remaining)
        buffer.withUnsafeBufferPointer { bufPtr in
            while outputCount < total {
                pcmSamples.append(computeSample(at: nextPosition, bufPtr: bufPtr))
                outputCount += 1
            }
        }
        return Self.packPCM(pcmSamples)
    }

    private var nextPosition: Double {
        Double(outputCount) * sampleRate / Self.outputRate
    }

    @inline(__always)
    private static func average(_ left: Float, _ right: Float) -> Float {
        // Scale each channel before summing to avoid overflow on finite inputs.
        (left.isFinite ? left * 0.5 : 0) + (right.isFinite ? right * 0.5 : 0)
    }

    @inline(__always)
    private func appendMono(_ sample: Float) {
        if inputCount == 0 {
            firstSample = sample
        }
        lastSample = sample
        buffer.append(sample)
        inputCount += 1
    }

    private func drainAvailable() -> Data {
        let limit = Double(inputCount - radius)
        guard nextPosition < limit else { return Data() }

        // Native 16 kHz direct pass-through without FIR convolution.
        if radius == 0 {
            let count = inputCount - outputCount
            var pcmSamples = [Int16]()
            pcmSamples.reserveCapacity(count)
            for idx in (outputCount - bufferStart)..<buffer.count {
                pcmSamples.append(Self.quantize(buffer[idx]))
            }
            outputCount = inputCount
            buffer.removeAll(keepingCapacity: true)
            bufferStart = inputCount
            return Self.packPCM(pcmSamples)
        }

        let estimated = max(1, Int(ceil((limit - nextPosition) * Self.outputRate / sampleRate)))
        var pcmSamples = [Int16]()
        pcmSamples.reserveCapacity(estimated)
        buffer.withUnsafeBufferPointer { bufPtr in
            var position = nextPosition
            while position < limit {
                pcmSamples.append(computeSample(at: position, bufPtr: bufPtr))
                outputCount += 1
                position = nextPosition
            }
        }

        // Drop samples that can no longer be referenced by any future filter window.
        let keepFrom = max(bufferStart, Int(floor(nextPosition)) - radius)
        let dropCount = keepFrom - bufferStart
        if dropCount >= Self.compactThreshold {
            buffer.removeFirst(dropCount)
            bufferStart = keepFrom
        }
        return Self.packPCM(pcmSamples)
    }

    @inline(__always)
    private func computeSample(at position: Double, bufPtr: UnsafeBufferPointer<Float>) -> Int16 {
        let center = Int(position)
        let phase = Int(((position - Double(center)) * Double(Self.phaseCount)).rounded())
        let kernel = kernels[phase]
        let startIndex = center - radius
        let endIndex = center + radius

        // Fast SIMD path: entire window sits contiguously inside `buffer`.
        if startIndex >= bufferStart && endIndex < inputCount, let base = bufPtr.baseAddress {
            var sum: Float = 0
            kernel.withUnsafeBufferPointer { kPtr in
                vDSP_dotpr(base + (startIndex - bufferStart), 1, kPtr.baseAddress!, 1, &sum, vDSP_Length(kernelLength))
            }
            return Self.quantize(sum)
        }

        // Boundary path (first ~2 ms or final finish() tail): edge-clamp to firstSample/lastSample.
        var sum: Double = 0
        var index = startIndex
        for coefficient in kernel {
            let sample: Float
            if index < 0 {
                sample = firstSample
            } else if index >= inputCount {
                sample = lastSample
            } else {
                sample = bufPtr[index - bufferStart]
            }
            sum += Double(sample) * Double(coefficient)
            index += 1
        }
        return Self.quantize(Float(sum))
    }

    @inline(__always)
    private static func quantize(_ value: Float) -> Int16 {
        let clipped = min(Float(1), max(Float(-1), value))
        let quantized = Int((Double(clipped) * 32_768.0).rounded())
        return Int16(clamping: quantized)
    }

    @inline(__always)
    private static func packPCM(_ samples: [Int16]) -> Data {
        guard !samples.isEmpty else { return Data() }
        return samples.withUnsafeBufferPointer { ptr in
            Data(buffer: ptr)
        }
    }

    private static func makeKernels(radius: Int, scale: Double) -> [[Float]] {
        // The Blackman-windowed sinc rolls off before the lower Nyquist frequency.
        let cutoff = 0.45 / scale
        return (0...phaseCount).map { phase in
            let fraction = Double(phase) / Double(phaseCount)
            let weights = (-radius...radius).map { tap -> Double in
                let distance = Double(tap) - fraction
                let windowPosition = distance / Double(radius)
                guard abs(windowPosition) < 1 else { return 0 }
                let angle = Double.pi * windowPosition
                let window = 0.42 + 0.5 * cos(angle) + 0.08 * cos(2 * angle)
                let sincAngle = 2 * Double.pi * cutoff * distance
                let sinc = sincAngle == 0 ? 1 : sin(sincAngle) / sincAngle
                return window * sinc
            }
            let gain = weights.reduce(0, +)
            return weights.map { Float($0 / gain) }
        }
    }
}
