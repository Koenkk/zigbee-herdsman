import {describe, expect, it} from "vitest";
import * as Zcl from "../../../src/zspec/zcl";
import {BuffaloZcl} from "../../../src/zspec/zcl/buffaloZcl";

const type = Zcl.BuffaloZclDataType.LIST_TUYA_DATAPOINT_VALUES;

function read(bytes: readonly number[], position = 0) {
    const buffalo = new BuffaloZcl(Buffer.from(bytes), position);
    const value = buffalo.read(type, {});

    return {value, position: buffalo.getPosition()};
}

const validSetpoint = [16, 2, 0, 4, 0, 0, 0, 19];

describe("Tuya datapoint structural validation", () => {
    it("preserves an empty list", () => {
        expect(read([])).toStrictEqual({
            value: [],
            position: 0,
        });
    });

    it("preserves a valid thermostat setpoint", () => {
        expect(read(validSetpoint)).toStrictEqual({
            value: [{dp: 16, datatype: 2, data: Buffer.from([0, 0, 0, 19])}],
            position: 8,
        });
    });

    it("preserves unknown datatypes", () => {
        expect(read([254, 125, 0, 1, 42])).toStrictEqual({
            value: [{dp: 254, datatype: 125, data: Buffer.from([42])}],
            position: 5,
        });
    });

    it("preserves zero-length datapoints", () => {
        expect(read([1, 0, 0, 0])).toStrictEqual({
            value: [{dp: 1, datatype: 0, data: Buffer.alloc(0)}],
            position: 4,
        });
    });

    it("preserves multiple complete datapoints", () => {
        expect(read([...validSetpoint, 36, 4, 0, 1, 1])).toStrictEqual({
            value: [
                {dp: 16, datatype: 2, data: Buffer.from([0, 0, 0, 19])},
                {dp: 36, datatype: 4, data: Buffer.from([1])},
            ],
            position: 13,
        });
    });

    it("supports a non-zero initial buffer position", () => {
        expect(read([9, 215, 2, 4, 57, ...validSetpoint], 5)).toStrictEqual({
            value: [{dp: 16, datatype: 2, data: Buffer.from([0, 0, 0, 19])}],
            position: 13,
        });
    });

    it.each([
        ["one byte", [1]],
        ["two bytes", [1, 2]],
        ["three bytes", [1, 2, 0]],
    ] as const)("rejects incomplete header: %s", (_name, bytes) => {
        expect(() => read(bytes)).toThrow();
    });

    it("rejects a truncated datapoint payload", () => {
        expect(() => read([16, 2, 0, 4, 0, 0, 0])).toThrow();
    });

    it("rejects a valid datapoint followed by an incomplete header", () => {
        expect(() => read([...validSetpoint, 36, 4])).toThrow();
    });

    it("rejects a valid datapoint followed by truncated data", () => {
        expect(() => read([...validSetpoint, 36, 4, 0, 1])).toThrow();
    });

    it("rejects the malformed real-world Moes thermostat report", () => {
        const frame = [9, 215, 2, 4, 57, 16, 2, 0, 4, 8, 16, 170, 2, 165, 6, 6, 0, 8, 16, 2, 0, 4, 0, 0];

        expect(() => read(frame, 5)).toThrow();
    });

    it("rejects the malformed report through ZCL frame parsing", () => {
        const frame = Buffer.from([9, 215, 2, 4, 57, 16, 2, 0, 4, 8, 16, 170, 2, 165, 6, 6, 0, 8, 16, 2, 0, 4, 0, 0]);

        expect(() => Zcl.Frame.fromBuffer(0xef00, Zcl.Header.fromBuffer(frame), frame, {})).toThrow();
    });
});
