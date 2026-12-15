import {describe, expect, it, vi} from "vitest";
import {DeconzAdapter} from "../../../src/adapter/deconz/adapter/deconzAdapter";
import type {ReceivedDataResponse} from "../../../src/adapter/deconz/driver/constants";
import * as ZSpec from "../../../src/zspec";
import * as Zdo from "../../../src/zspec/zdo";

function createAdapterWithUndefinedZdo(): DeconzAdapter {
    const adapter = new DeconzAdapter(
        {
            panID: 0x1a62,
            extendedPanID: [0, 0, 0, 0, 0, 0, 0, 0],
            channelList: [11],
            networkKey: new Array(16).fill(1),
        },
        {port: "/dev/null"},
        "",
        {},
    );
    const internals = adapter as unknown as {
        driver: {enqueueApsDataRequest: () => Promise<number>};
        waitForData: () => Promise<ReceivedDataResponse>;
    };
    vi.spyOn(internals.driver, "enqueueApsDataRequest").mockResolvedValue(0);
    vi.spyOn(internals, "waitForData").mockResolvedValue({zdo: undefined} as unknown as ReceivedDataResponse);
    return adapter;
}

describe("DeconzAdapter sendZdo", () => {
    it("throws when indication resolves with undefined zdo payload", async () => {
        const adapter = createAdapterWithUndefinedZdo();
        await expect(adapter.sendZdo(ZSpec.BLANK_EUI64, 0x1234, Zdo.ClusterId.NODE_DESCRIPTOR_REQUEST, Buffer.alloc(3), false)).rejects.toThrow(
            "Malformed ZDO response",
        );
    });

    it("falls back to endpoint [1] for coordinator active endpoints when zdo payload is undefined", async () => {
        const adapter = createAdapterWithUndefinedZdo();
        const res = await adapter.sendZdo(ZSpec.BLANK_EUI64, 0x0000, Zdo.ClusterId.ACTIVE_ENDPOINTS_REQUEST, Buffer.alloc(3), false);
        expect(res).toEqual([Zdo.Status.SUCCESS, {endpointList: [1], nwkAddress: 0}]);
    });
});
