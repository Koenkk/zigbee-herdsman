import {describe, expect, it} from "vitest";
import {ApsAddressMode, CommandStatus, FirmwareCommand, type ReceivedDataResponse} from "../../../src/adapter/deconz/driver/constants";
import processFrame, {frameParserEvents} from "../../../src/adapter/deconz/driver/frameParser";
import * as Zdo from "../../../src/zspec/zdo";

function buildApsDataIndicationFrame(options: {
    seqNr: number;
    srcAddrMode: ApsAddressMode;
    srcAddr16?: number;
    srcAddr64?: bigint;
    profileId: number;
    clusterId: number;
    asdu: Uint8Array;
}): Uint8Array {
    const srcLen = options.srcAddrMode === ApsAddressMode.Ieee ? 8 : options.srcAddrMode === ApsAddressMode.NwkAndIeee ? 10 : 2;
    // header(3) + frameLength(2) + payloadLength(2) + deviceState(1) + destMode(1) + dest16(2) + destEp(1) + srcMode(1) + srcAddr + srcEp(1) + profile(2) + cluster(2) + asduLen(2) + asdu + reserved(2) + lqi(1) + rssi(1)
    const totalLen = 3 + 2 + 2 + 1 + 1 + 2 + 1 + 1 + srcLen + 1 + 2 + 2 + 2 + options.asdu.length + 2 + 1 + 1;
    const buf = new ArrayBuffer(totalLen);
    const view = new DataView(buf);
    let pos = 0;

    view.setUint8(pos++, FirmwareCommand.ApsDataIndication);
    view.setUint8(pos++, options.seqNr);
    view.setUint8(pos++, CommandStatus.Success);
    view.setUint16(pos, totalLen, true);
    pos += 2;
    view.setUint16(pos, totalLen - 7, true);
    pos += 2;
    view.setUint8(pos++, 0x22); // deviceState
    view.setUint8(pos++, ApsAddressMode.Nwk);
    view.setUint16(pos, 0x0000, true);
    pos += 2;
    view.setUint8(pos++, 0x00); // destEndpoint
    view.setUint8(pos++, options.srcAddrMode);

    if (options.srcAddrMode === ApsAddressMode.Ieee) {
        view.setBigUint64(pos, options.srcAddr64 ?? 0n, true);
        pos += 8;
    } else {
        view.setUint16(pos, options.srcAddr16 ?? 0, true);
        pos += 2;
        if (options.srcAddrMode === ApsAddressMode.NwkAndIeee) {
            view.setBigUint64(pos, options.srcAddr64 ?? 0n, true);
            pos += 8;
        }
    }

    view.setUint8(pos++, 0x00); // srcEndpoint
    view.setUint16(pos, options.profileId, true);
    pos += 2;
    view.setUint16(pos, options.clusterId, true);
    pos += 2;
    view.setUint16(pos, options.asdu.length, true);
    pos += 2;
    new Uint8Array(buf, pos, options.asdu.length).set(options.asdu);
    pos += options.asdu.length;
    view.setUint16(pos, 0, true);
    pos += 2;
    view.setUint8(pos++, 200); // lqi
    view.setInt8(pos++, -50); // rssi

    return new Uint8Array(buf);
}

describe("deconz frameParser", () => {
    it("parses APS-DATA.indication with IEEE source address mode (3)", () => {
        const received: ReceivedDataResponse[] = [];
        const onPayload = (payload: ReceivedDataResponse) => received.push(payload);
        frameParserEvents.on("receivedDataPayload", onPayload);
        try {
            const asdu = new Uint8Array([0x01, 0x02, 0x03]);
            const frame = buildApsDataIndicationFrame({
                seqNr: 1,
                srcAddrMode: ApsAddressMode.Ieee,
                srcAddr64: 0x0011223344556677n,
                profileId: 0x0104,
                clusterId: 0x0006,
                asdu,
            });

            processFrame(frame);

            expect(received).toHaveLength(1);
            expect(received[0].srcAddrMode).toBe(ApsAddressMode.Ieee);
            expect(received[0].srcAddr16).toBe(0xfffe);
            expect(received[0].srcAddr64).toBe("0011223344556677");
            expect(received[0].zdo).toBeUndefined();
        } finally {
            frameParserEvents.off("receivedDataPayload", onPayload);
        }
    });

    it("does not throw when receiving an incoming ZDO request cluster (e.g. NODE_DESCRIPTOR_REQUEST 0x0002)", () => {
        const received: ReceivedDataResponse[] = [];
        const onPayload = (payload: ReceivedDataResponse) => received.push(payload);
        frameParserEvents.on("receivedDataPayload", onPayload);
        try {
            // TSN 0x57, NWK 0x0000
            const asdu = new Uint8Array([0x57, 0x00, 0x00]);
            const frame = buildApsDataIndicationFrame({
                seqNr: 87,
                srcAddrMode: ApsAddressMode.Nwk,
                srcAddr16: 0xebd6,
                profileId: Zdo.ZDO_PROFILE_ID,
                clusterId: Zdo.ClusterId.NODE_DESCRIPTOR_REQUEST,
                asdu,
            });

            processFrame(frame);

            expect(received).toHaveLength(1);
            expect(received[0].clusterId).toBe(Zdo.ClusterId.NODE_DESCRIPTOR_REQUEST);
            expect(received[0].zdo).toBeUndefined();
        } finally {
            frameParserEvents.off("receivedDataPayload", onPayload);
        }
    });

    it("emits indication with undefined zdo when readResponse throws on malformed ZDO response", () => {
        const received: ReceivedDataResponse[] = [];
        const onPayload = (payload: ReceivedDataResponse) => received.push(payload);
        frameParserEvents.on("receivedDataPayload", onPayload);
        try {
            // Truncated NODE_DESCRIPTOR_RESPONSE (0x8002) payload
            const asdu = new Uint8Array([0x58]);
            const frame = buildApsDataIndicationFrame({
                seqNr: 88,
                srcAddrMode: ApsAddressMode.Nwk,
                srcAddr16: 0xebd6,
                profileId: Zdo.ZDO_PROFILE_ID,
                clusterId: Zdo.ClusterId.NODE_DESCRIPTOR_RESPONSE,
                asdu,
            });

            processFrame(frame);

            expect(received).toHaveLength(1);
            expect(received[0].clusterId).toBe(Zdo.ClusterId.NODE_DESCRIPTOR_RESPONSE);
            expect(received[0].zdo).toBeUndefined();
        } finally {
            frameParserEvents.off("receivedDataPayload", onPayload);
        }
    });
});
