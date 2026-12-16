import AudioToolbox
import CoreAudio
import Foundation

struct CaptureDevice: Encodable {
    enum Kind: String, Encodable {
        case input, system
    }

    let id: String
    let name: String
    let kind: Kind
    var channels: Int?
    var builtIn: Bool?
}

struct DeviceList: Encodable {
    let devices: [CaptureDevice]
}

func listAudioDevices() -> [CaptureDevice] {
    let inputs = audioDeviceIDs().compactMap { deviceID -> CaptureDevice? in
        var address = propertyAddress(kAudioDevicePropertyStreams, scope: kAudioObjectPropertyScopeInput)
        var size: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(deviceID, &address, 0, nil, &size) == noErr,
              size > 0,
              let id = stringProperty(kAudioDevicePropertyDeviceUID, of: deviceID),
              let name = stringProperty(kAudioObjectPropertyName, of: deviceID) else {
            return nil
        }
        address = propertyAddress(kAudioDevicePropertyStreamConfiguration, scope: kAudioObjectPropertyScopeInput)
        var channels: Int?
        if AudioObjectGetPropertyDataSize(deviceID, &address, 0, nil, &size) == noErr,
           size >= MemoryLayout<AudioBufferList>.size {
            let raw = UnsafeMutableRawPointer.allocate(byteCount: Int(size), alignment: MemoryLayout<AudioBufferList>.alignment)
            defer { raw.deallocate() }
            if AudioObjectGetPropertyData(deviceID, &address, 0, nil, &size, raw) == noErr {
                let buffers = UnsafeMutableAudioBufferListPointer(raw.assumingMemoryBound(to: AudioBufferList.self))
                channels = buffers.reduce(0) { $0 + Int($1.mNumberChannels) }
            }
        }
        address = propertyAddress(kAudioDevicePropertyTransportType)
        var transport: UInt32 = 0
        size = UInt32(MemoryLayout<UInt32>.size)
        let builtIn = AudioObjectGetPropertyData(deviceID, &address, 0, nil, &size, &transport) == noErr
            && transport == kAudioDeviceTransportTypeBuiltIn
        return CaptureDevice(id: id, name: name, kind: .input, channels: channels, builtIn: builtIn)
    }
    return inputs + [CaptureDevice(id: "system-default", name: "System Audio", kind: .system)]
}

private func audioDeviceIDs() -> [AudioDeviceID] {
    let system = AudioObjectID(kAudioObjectSystemObject)
    var address = propertyAddress(kAudioHardwarePropertyDevices)
    var size: UInt32 = 0
    let stride = MemoryLayout<AudioDeviceID>.stride
    guard AudioObjectGetPropertyDataSize(system, &address, 0, nil, &size) == noErr,
          Int(size) >= stride else {
        return []
    }

    var ids = [AudioDeviceID](repeating: kAudioObjectUnknown, count: Int(size) / stride)
    let status = ids.withUnsafeMutableBytes { buffer -> OSStatus in
        guard let storage = buffer.baseAddress else { return kAudioHardwareUnspecifiedError }
        size = UInt32(buffer.count)
        return AudioObjectGetPropertyData(system, &address, 0, nil, &size, storage)
    }
    guard status == noErr else { return [] }
    return Array(ids.prefix(Int(size) / stride))
}

private func stringProperty(_ selector: AudioObjectPropertySelector, of device: AudioDeviceID) -> String? {
    var address = propertyAddress(selector)
    var value: Unmanaged<CFString>?
    var size = UInt32(MemoryLayout.size(ofValue: value))
    guard AudioObjectGetPropertyData(device, &address, 0, nil, &size, &value) == noErr,
          let value else {
        return nil
    }
    return value.takeRetainedValue() as String
}

private func propertyAddress(
    _ selector: AudioObjectPropertySelector,
    scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal
) -> AudioObjectPropertyAddress {
    AudioObjectPropertyAddress(
        mSelector: selector,
        mScope: scope,
        mElement: kAudioObjectPropertyElementMain
    )
}
