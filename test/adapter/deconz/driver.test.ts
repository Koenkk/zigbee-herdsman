import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {ApsAddressMode, type ApsDataRequest, type ApsRequest, CommandStatus, FirmwareCommand} from "../../../src/adapter/deconz/driver/constants";
import Driver, {
    APS_BUSY_BACKOFF_MAX_MS,
    APS_BUSY_BACKOFF_MS,
    APS_IN_FLIGHT_LIMIT_UNTRUSTED_FLAG,
    apsBusyQueue,
    apsQueue,
    apsRequestsInFlightLimit,
    type DriverOptions,
} from "../../../src/adapter/deconz/driver/driver";
import processFrame from "../../../src/adapter/deconz/driver/frameParser";
import type {AdapterTransport} from "../../../src/adapter/transport";
import type {NetworkOptions} from "../../../src/adapter/tstype";

const CONBEE2_OLD = 0x26780700;
const CONBEE2_FIXED = 0x28020700;
const CONBEE3 = 0x26520900;
const CONBEE1 = 0x26720500;

const T0 = 1_000_000;

function apsDataRequest(requestId: number, timeout = 10000): ApsDataRequest {
    return {
        requestId,
        destAddrMode: ApsAddressMode.Nwk,
        destAddr16: 0x1234,
        destEndpoint: 1,
        profileId: 0x104,
        clusterId: 0x0006,
        srcEndpoint: 1,
        asduLength: 3,
        asduPayload: [0x01, requestId, 0x00],
        txOptions: 0,
        radius: 30,
        timeout,
    };
}

/** An APS-DATA.request the driver already sent, as if enqueueApsDataRequest() and processApsQueue() ran. */
function sentRequest(seqNumber: number, queuedAt: number, deadline: number) {
    const reject = vi.fn();
    const req: ApsRequest = {
        commandId: FirmwareCommand.ApsDataRequest,
        request: apsDataRequest(seqNumber),
        seqNumber,
        resolve: vi.fn(),
        reject,
        ts: queuedAt,
        queuedAt,
        deadline,
    };
    return {req, reject};
}

/** The firmware's answer to an APS-DATA.request: [cmd, seq, status, len16, payloadLen16, deviceState, requestId]. */
function requestResponse(seqNumber: number, status: CommandStatus): Uint8Array {
    return new Uint8Array([FirmwareCommand.ApsDataRequest, seqNumber, status, 0x09, 0x00, 0x02, 0x00, 0x22, seqNumber]);
}

describe("deCONZ driver APS flow control", () => {
    let write: ReturnType<typeof vi.fn>;

    function makeDriver(firmwareVersion: number, options?: DriverOptions): Driver {
        const transport = {write, on: vi.fn()} as unknown as AdapterTransport;
        const driver = new Driver(transport, {} as NetworkOptions, undefined, [], options);
        driver.paramFirmwareVersion = firmwareVersion;
        return driver;
    }

    /** Lets the driver send as long as its own gates allow, as the firmware status polling would. */
    function pump(driver: Driver, times: number): void {
        for (let i = 0; i < times; i++) {
            // biome-ignore lint/suspicious/noExplicitAny: driver internals under test
            (driver as any).txState = 0;
            // biome-ignore lint/suspicious/noExplicitAny: driver internals under test
            (driver as any).processApsQueue();
        }
    }

    function enqueue(driver: Driver, count: number): void {
        for (let i = 0; i < count; i++) {
            driver.enqueueApsDataRequest(apsDataRequest(i + 1)).catch(() => {});
        }
    }

    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(T0);
        write = vi.fn(() => true);
        apsQueue.length = 0;
        apsBusyQueue.length = 0;
    });

    afterEach(() => {
        vi.useRealTimers();
        apsQueue.length = 0;
        apsBusyQueue.length = 0;
    });

    describe("apsRequestsInFlightLimit", () => {
        it("caps old ConBee II / RaspBee II firmware, whose free-slots flag can't be trusted", () => {
            expect(apsRequestsInFlightLimit(CONBEE2_OLD)).toStrictEqual(APS_IN_FLIGHT_LIMIT_UNTRUSTED_FLAG);
            expect(apsRequestsInFlightLimit(0x28010700)).toStrictEqual(APS_IN_FLIGHT_LIMIT_UNTRUSTED_FLAG);
        });

        it("caps ConBee I / RaspBee I and unknown firmware", () => {
            expect(apsRequestsInFlightLimit(CONBEE1)).toStrictEqual(APS_IN_FLIGHT_LIMIT_UNTRUSTED_FLAG);
            expect(apsRequestsInFlightLimit(0)).toStrictEqual(APS_IN_FLIGHT_LIMIT_UNTRUSTED_FLAG);
        });

        it("leaves flow control to the firmware from 0x28020700 and on ConBee III", () => {
            expect(apsRequestsInFlightLimit(CONBEE2_FIXED)).toStrictEqual(Number.POSITIVE_INFINITY);
            expect(apsRequestsInFlightLimit(0x28030700)).toStrictEqual(Number.POSITIVE_INFINITY);
            expect(apsRequestsInFlightLimit(CONBEE3)).toStrictEqual(Number.POSITIVE_INFINITY);
        });

        it("uses the concurrent adapter option when given", () => {
            expect(apsRequestsInFlightLimit(CONBEE2_OLD, 3)).toStrictEqual(3);
            expect(apsRequestsInFlightLimit(CONBEE2_FIXED, 12)).toStrictEqual(12);
            expect(apsRequestsInFlightLimit(CONBEE2_OLD, 0)).toStrictEqual(APS_IN_FLIGHT_LIMIT_UNTRUSTED_FLAG);
        });
    });

    describe("processApsQueue", () => {
        it("keeps the requests beyond the in-flight cap queued on old firmware", () => {
            const driver = makeDriver(CONBEE2_OLD);
            enqueue(driver, 12);
            pump(driver, 12);

            expect(write).toHaveBeenCalledTimes(APS_IN_FLIGHT_LIMIT_UNTRUSTED_FLAG);
            expect(apsBusyQueue.length).toStrictEqual(APS_IN_FLIGHT_LIMIT_UNTRUSTED_FLAG);
            expect(apsQueue.map((r) => r.request.requestId)).toStrictEqual([9, 10, 11, 12]);
        });

        it("sends the next request once a confirm frees a slot", () => {
            const driver = makeDriver(CONBEE2_OLD);
            enqueue(driver, 10);
            pump(driver, 10);
            apsBusyQueue.shift(); // confirm received for the first request
            pump(driver, 10);

            expect(write).toHaveBeenCalledTimes(APS_IN_FLIGHT_LIMIT_UNTRUSTED_FLAG + 1);
            expect(apsQueue.map((r) => r.request.requestId)).toStrictEqual([10]);
        });

        it("sends everything on fixed firmware", () => {
            const driver = makeDriver(CONBEE2_FIXED);
            enqueue(driver, 12);
            pump(driver, 12);

            expect(write).toHaveBeenCalledTimes(12);
            expect(apsQueue.length).toStrictEqual(0);
        });

        it("honours the concurrent option", () => {
            const driver = makeDriver(CONBEE2_FIXED, {concurrent: 3});
            enqueue(driver, 5);
            pump(driver, 5);

            expect(write).toHaveBeenCalledTimes(3);
        });

        it("spaces requests by the delay option", () => {
            const driver = makeDriver(CONBEE2_FIXED, {delay: 50});
            enqueue(driver, 3);
            pump(driver, 3);
            expect(write).toHaveBeenCalledTimes(1);

            vi.setSystemTime(T0 + 49);
            pump(driver, 3);
            expect(write).toHaveBeenCalledTimes(1);

            vi.setSystemTime(T0 + 50);
            pump(driver, 3);
            expect(write).toHaveBeenCalledTimes(2);
        });

        it("fails requests that could not be sent until their deadline", () => {
            const driver = makeDriver(CONBEE2_OLD, {concurrent: 1});
            const first = driver.enqueueApsDataRequest(apsDataRequest(1, 2000));
            const second = driver.enqueueApsDataRequest(apsDataRequest(2, 2000));
            pump(driver, 2);

            vi.setSystemTime(T0 + 2000);
            // biome-ignore lint/suspicious/noExplicitAny: driver internals under test
            (driver as any).processApsBusyQueueTimeouts();

            expect(apsQueue.length).toStrictEqual(0);
            return Promise.all([
                expect(second).rejects.toThrow("Timeout for queued APS-DATA.request"),
                // still waiting for its confirm, which has its own timeout measured from sending
                expect(Promise.race([first.then(() => "settled"), Promise.resolve("pending")])).resolves.toStrictEqual("pending"),
            ]);
        });
    });

    describe("Busy answers", () => {
        it("reschedules the request with a backoff instead of failing it", () => {
            const {req, reject} = sentRequest(7, T0, T0 + 10000);
            apsBusyQueue.push(req);

            processFrame(requestResponse(7, CommandStatus.Busy));

            expect(reject).not.toHaveBeenCalled();
            expect(apsBusyQueue.length).toStrictEqual(0);
            expect(apsQueue).toStrictEqual([req]);
            expect(req.busyRetries).toStrictEqual(1);
            expect(req.retryAt).toStrictEqual(T0 + APS_BUSY_BACKOFF_MS);
        });

        it("grows the backoff up to its maximum", () => {
            const {req} = sentRequest(7, T0, T0 + 10000);

            for (let i = 0; i < 8; i++) {
                apsQueue.length = 0;
                apsBusyQueue.push(req);
                processFrame(requestResponse(7, CommandStatus.Busy));
            }

            expect(req.busyRetries).toStrictEqual(8);
            expect(req.retryAt).toStrictEqual(T0 + APS_BUSY_BACKOFF_MAX_MS);
        });

        it("puts rescheduled requests back in their original order", () => {
            const a = sentRequest(1, T0 + 1, T0 + 10000);
            const b = sentRequest(2, T0 + 2, T0 + 10000);
            const c = sentRequest(3, T0 + 3, T0 + 10000);
            apsQueue.push(c.req);
            apsBusyQueue.push(a.req, b.req);

            processFrame(requestResponse(2, CommandStatus.Busy));
            processFrame(requestResponse(1, CommandStatus.Busy));

            expect(apsQueue.map((r) => r.seqNumber)).toStrictEqual([1, 2, 3]);
        });

        it("fails the request once its deadline has passed", () => {
            const {req, reject} = sentRequest(7, T0 - 10000, T0);
            apsBusyQueue.push(req);

            processFrame(requestResponse(7, CommandStatus.Busy));

            expect(apsQueue.length).toStrictEqual(0);
            expect(reject).toHaveBeenCalledTimes(1);
            expect(reject.mock.calls[0][0].message).toContain("failed with status: Busy");
        });

        it("still fails other error statuses right away", () => {
            const {req, reject} = sentRequest(7, T0, T0 + 10000);
            apsBusyQueue.push(req);

            processFrame(requestResponse(7, CommandStatus.Error));

            expect(apsQueue.length).toStrictEqual(0);
            expect(reject.mock.calls[0][0].message).toContain("failed with status: Error");
        });

        it("holds the rescheduled request back until its backoff ends", () => {
            const driver = makeDriver(CONBEE2_FIXED);
            enqueue(driver, 1);
            pump(driver, 1);
            expect(write).toHaveBeenCalledTimes(1);
            const seq = apsBusyQueue[0].seqNumber;

            processFrame(requestResponse(seq, CommandStatus.Busy));
            pump(driver, 1);
            expect(write).toHaveBeenCalledTimes(1);

            vi.setSystemTime(T0 + APS_BUSY_BACKOFF_MS);
            pump(driver, 1);
            expect(write).toHaveBeenCalledTimes(2);
            expect(apsBusyQueue.length).toStrictEqual(1);
        });

        it("sends each attempt with a fresh sequence number", () => {
            const driver = makeDriver(CONBEE2_FIXED);
            enqueue(driver, 1);
            pump(driver, 1);
            const first = apsBusyQueue[0].seqNumber;

            processFrame(requestResponse(first, CommandStatus.Busy));
            vi.setSystemTime(T0 + APS_BUSY_BACKOFF_MS);
            pump(driver, 1);
            const second = apsBusyQueue[0].seqNumber;

            expect(second).not.toStrictEqual(first);
            expect(write.mock.calls[1][0]).not.toStrictEqual(write.mock.calls[0][0]);

            // a late answer to the first attempt no longer matches the resent request
            processFrame(requestResponse(first, CommandStatus.Busy));
            expect(apsBusyQueue.map((r) => r.seqNumber)).toStrictEqual([second]);
            expect(apsQueue.length).toStrictEqual(0);
        });
    });
});
