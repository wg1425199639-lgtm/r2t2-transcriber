import Testing
@testable import capture_mac

@Test func channelRouting() {
    #expect(InputRoute(count: 1, channel: 0)?.indices == [0])
    #expect(InputRoute(count: 16, channel: 0)?.indices == [0, 1])
    #expect(InputRoute(count: 8, channel: 8)?.indices == [7])
    #expect(InputRoute(count: 2, channel: 2)?.indices == [1])
    #expect(InputRoute(count: 1, channel: 2) == nil)
    #expect(InputRoute(count: 0, channel: 0) == nil)
}

@Test func microphoneUsesTheSelectedInputClock() {
    for (rate, channels) in [(24_000.0, UInt32(1)), (48_000.0, UInt32(8)), (44_100.0, UInt32(2))] {
        let format = InputUnit.clientFormat(rate: rate, channels: channels)
        #expect(format?.sampleRate == rate)
        #expect(format?.channelCount == channels)
        #expect(format?.isInterleaved == false)
    }
    #expect(InputUnit.clientFormat(rate: 0, channels: 1) == nil)
    #expect(InputUnit.clientFormat(rate: 24_000, channels: 0) == nil)
}
