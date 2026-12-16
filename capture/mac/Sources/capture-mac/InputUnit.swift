import AVFoundation
import AudioToolbox
import CoreAudio

/// A dedicated input-only HAL unit. The default output device (including a
/// Bluetooth headset) must not dictate the selected input's sample rate.
final class InputUnit {
    private var unit: AudioUnit?
    private var buffer: AVAudioPCMBuffer?
    private var receive: ((AVAudioPCMBuffer) -> Void)?
    private var failed: ((OSStatus) -> Void)?

    static func clientFormat(rate: Double, channels: UInt32) -> AVAudioFormat? {
        guard rate.isFinite, rate > 0, (1...256).contains(channels) else { return nil }
        if channels > 2 {
            // Capture cards expose discrete channels without a speaker layout.
            guard let layout = AVAudioChannelLayout(layoutTag: kAudioChannelLayoutTag_DiscreteInOrder | channels)
            else { return nil }
            return AVAudioFormat(standardFormatWithSampleRate: rate, channelLayout: layout)
        }
        return AVAudioFormat(standardFormatWithSampleRate: rate, channels: channels)
    }

    private static func check(_ status: OSStatus, _ step: String) throws {
        if status != noErr {
            throw MicCapture.StartError.deviceUnavailable("\(step)失败（Core Audio \(status)）")
        }
    }

    func configure(device: AudioDeviceID) throws -> AVAudioFormat {
        var spec = AudioComponentDescription(componentType: kAudioUnitType_Output,
            componentSubType: kAudioUnitSubType_HALOutput, componentManufacturer: kAudioUnitManufacturer_Apple,
            componentFlags: 0, componentFlagsMask: 0)
        guard let component = AudioComponentFindNext(nil, &spec) else {
            throw MicCapture.StartError.deviceUnavailable("无法加载系统音频输入组件")
        }
        var created: AudioUnit?
        try Self.check(AudioComponentInstanceNew(component, &created), "创建音频输入")
        guard let created else { throw MicCapture.StartError.deviceUnavailable("无法创建音频输入") }
        unit = created
        var on: UInt32 = 1, off: UInt32 = 0, selected = device
        let word = UInt32(MemoryLayout<UInt32>.size)
        try Self.check(AudioUnitSetProperty(created, kAudioOutputUnitProperty_EnableIO,
            kAudioUnitScope_Input, 1, &on, word), "启用输入")
        try Self.check(AudioUnitSetProperty(created, kAudioOutputUnitProperty_EnableIO,
            kAudioUnitScope_Output, 0, &off, word), "关闭播放端")
        try Self.check(AudioUnitSetProperty(created, kAudioOutputUnitProperty_CurrentDevice,
            kAudioUnitScope_Global, 0, &selected, word), "选择输入设备")

        var hardware = AudioStreamBasicDescription()
        var size = UInt32(MemoryLayout.size(ofValue: hardware))
        try Self.check(AudioUnitGetProperty(created, kAudioUnitProperty_StreamFormat,
            kAudioUnitScope_Input, 1, &hardware, &size), "读取设备采样率")
        guard let format = Self.clientFormat(rate: hardware.mSampleRate, channels: hardware.mChannelsPerFrame) else {
            throw MicCapture.StartError.deviceUnavailable("设备采样率或声道数无效，请刷新音源")
        }
        try Self.check(AudioUnitSetProperty(created, kAudioUnitProperty_StreamFormat,
            kAudioUnitScope_Output, 1, format.streamDescription, size), "同步麦克风采样率")
        var maximum: UInt32 = 0
        size = word
        try Self.check(AudioUnitGetProperty(created, kAudioUnitProperty_MaximumFramesPerSlice,
            kAudioUnitScope_Global, 0, &maximum, &size), "读取输入缓冲区大小")
        guard maximum <= 65536,
              let samples = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: max(maximum, 4096)) else {
            throw MicCapture.StartError.deviceUnavailable("无法分配音频输入缓冲区")
        }
        buffer = samples
        return format
    }

    func start(receive: @escaping (AVAudioPCMBuffer) -> Void, failed: @escaping (OSStatus) -> Void) throws {
        guard let unit else { throw MicCapture.StartError.deviceUnavailable("未选择音频输入") }
        self.receive = receive
        self.failed = failed
        var callback = AURenderCallbackStruct(inputProc: { context, flags, time, _, frames, _ in
            let input = Unmanaged<InputUnit>.fromOpaque(context).takeUnretainedValue()
            guard let unit = input.unit, let buffer = input.buffer, frames <= buffer.frameCapacity else {
                input.failed?(kAudioUnitErr_TooManyFramesToProcess)
                return noErr
            }
            buffer.frameLength = frames
            let status = AudioUnitRender(unit, flags, time, 1, frames, buffer.mutableAudioBufferList)
            if status == noErr { input.receive?(buffer) } else { input.failed?(status) }
            return noErr
        }, inputProcRefCon: Unmanaged.passUnretained(self).toOpaque())
        try Self.check(AudioUnitSetProperty(unit, kAudioOutputUnitProperty_SetInputCallback,
            kAudioUnitScope_Global, 0, &callback, UInt32(MemoryLayout.size(ofValue: callback))), "设置采集回调")
        try Self.check(AudioUnitInitialize(unit), "初始化麦克风")
        try Self.check(AudioOutputUnitStart(unit), "启动麦克风")
    }

    func stop() {
        guard let unit else { return }
        AudioOutputUnitStop(unit)
        AudioUnitUninitialize(unit)
        AudioComponentInstanceDispose(unit)
        self.unit = nil
        receive = nil
        failed = nil
        buffer = nil
    }

    deinit { stop() }
}
