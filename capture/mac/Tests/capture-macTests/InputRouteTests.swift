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
