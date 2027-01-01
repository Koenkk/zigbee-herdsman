import {createCipheriv} from "node:crypto";
import type {Adapter} from "../adapter";
import type {ZclPayload} from "../adapter/events";
import {wait} from "../utils";
import {logger} from "../utils/logger";
import {assertString} from "../utils/utils";
import * as ZSpec from "../zspec";
import * as Zcl from "../zspec/zcl";
import * as Zdo from "../zspec/zdo";
import {Device} from "./model";

const NS = "zh:controller:touchlink";
const scanChannels = [11, 15, 20, 25, 12, 13, 14, 16, 17, 18, 19, 21, 22, 23, 24, 26];

const INVITE_SCAN_ATTEMPTS = 5;
const INVITE_SCAN_TIMEOUT = 500;
/** Time the target gets to answer a scan after another device answered first */
const INVITE_TARGET_GRACE = 500;
const INVITE_RESPONSE_TIMEOUT = 3000;
const INVITE_CONFIRM_ATTEMPTS = 5;
const INVITE_CONFIRM_INTERVAL = 2000;

/** Touchlink key indexes (ZLL spec 8.7.4), same as `EmberZllKeyIndex`. */
export const TOUCHLINK_KEY_INDEX_DEVELOPMENT = 0x00;
export const TOUCHLINK_KEY_INDEX_MASTER = 0x04;
export const TOUCHLINK_KEY_INDEX_CERTIFICATION = 0x0f;

/** Publicly leaked (March 2015) ZLL master key, key index 4. md5 matches the one used by Z3sec (68eba85ac7514d786fce56731e24f9c8). */
export const TOUCHLINK_MASTER_KEY = Buffer.from("9F5595F10257C8A469CBF42BC93FEE31", "hex");
/** ZLL certification key (public, Silicon Labs zll-types.h), key index 15. */
export const TOUCHLINK_CERTIFICATION_KEY = Buffer.from("C0C1C2C3C4C5C6C7C8C9CACBCCCDCECF", "hex");

export interface TouchlinkNetworkInfo {
    networkKey: number[];
    panID: number;
    /** `0x${string}`, same format as the IEEE address */
    extendedPanID: string;
    /** Logical channel of the network (NOT the channel used for the Touchlink scan) */
    channel: number;
    nwkUpdateID: number;
}

interface InviteScanResponse {
    responseID: number;
    keyBitmask: number;
    touchlinkInformation: number;
}

/** The device which is currently being invited, from just before the join request is sent until confirmed / failed. */
interface PendingInvite {
    /** lower case */
    ieeeAddr: string;
    /** network address assigned with the join request */
    nwkAddr: number;
    /** handed over to the controller */
    joined: boolean;
    /** touchlink was stopped */
    cancelled: boolean;
    /** InterPAN channel is already restored */
    restored: boolean;
    /** announce received before the channel was restored, handed over after the restore */
    announced?: {networkAddress: number; via: string};
    /** resolves `woken`, on joined / cancelled */
    wake: () => void;
    woken: Promise<void>;
}

const aes128EcbEncrypt = (key: Buffer, data: Buffer): Buffer => {
    const cipher = createCipheriv("aes-128-ecb", key, null);
    cipher.setAutoPadding(false);
    return Buffer.concat([cipher.update(data), cipher.final()]);
};

/**
 * Select the key index to use from the `keyBitmask` of a scan response.
 * The bit position in the bitmask is the key index (bit 0 = development, bit 4 = master, bit 15 = certification).
 * The master key is preferred, then the certification key, then the development key.
 */
export const selectKeyIndex = (keyBitmask: number): number => {
    for (const keyIndex of [TOUCHLINK_KEY_INDEX_MASTER, TOUCHLINK_KEY_INDEX_CERTIFICATION, TOUCHLINK_KEY_INDEX_DEVELOPMENT]) {
        if ((keyBitmask & (1 << keyIndex)) !== 0) {
            return keyIndex;
        }
    }

    throw new Error(`No supported touchlink key (key bitmask '0x${keyBitmask.toString(16)}')`);
};

/**
 * Compute the key that is used to encrypt the network key (ZLL spec 8.7.4 and 8.7.5.2.3).
 * - key index 0 (development): "PhLi" || transactionID || "CLSN" || responseID
 * - key index 4 (master) / 15 (certification): AES-128-ECB(key, transactionID || transactionID || responseID || responseID)
 *
 * Byte order: both IDs are fed to the crypto as the 32-bit integer in big-endian, i.e. the reverse of the
 * little-endian byte order in which they travel over the air.
 *
 * Reference: Z3sec, https://github.com/IoTsec/Z3sec/blob/master/z3sec/touchlink_crypt.py (`encrypt_network_key`, the
 * IDs are parsed as `XLEIntField` and packed with `struct.pack(">I", ...)`; its network key decryption is
 * proven against real Philips Hue / IKEA devices, see also https://www.wim.uni-mannheim.de/media/Lehrstuehle/wim/ths/STAFF/mueller.christian/wisec2017_touchlink.pdf).
 */
export const getTransportKey = (keyIndex: number, transactionID: number, responseID: number): Buffer => {
    const transaction = Buffer.alloc(4);
    transaction.writeUInt32BE(transactionID);
    const response = Buffer.alloc(4);
    response.writeUInt32BE(responseID);

    if (keyIndex === TOUCHLINK_KEY_INDEX_DEVELOPMENT) {
        return Buffer.concat([Buffer.from("PhLi", "ascii"), transaction, Buffer.from("CLSN", "ascii"), response]);
    }

    let key: Buffer;

    if (keyIndex === TOUCHLINK_KEY_INDEX_MASTER) {
        key = TOUCHLINK_MASTER_KEY;
    } else if (keyIndex === TOUCHLINK_KEY_INDEX_CERTIFICATION) {
        key = TOUCHLINK_CERTIFICATION_KEY;
    } else {
        throw new Error(`Unsupported Touchlink key index '${keyIndex}'`);
    }

    return aes128EcbEncrypt(key, Buffer.concat([transaction, transaction, response, response]));
};

/**
 * Encrypt the network key for the `encryptedNetworkKey` field of the network start/join commands.
 * The network key is used as-is (same byte order as in a APS transport key) and the output is put as-is in the
 * frame (`SEC_KEY` is written in buffer order), same as Z3sec.
 */
export const encryptNetworkKey = (networkKey: Buffer | number[], keyIndex: number, transactionID: number, responseID: number): Buffer => {
    const key = Buffer.from(networkKey);

    if (key.length !== 16) {
        throw new Error(`Network key must be 16 bytes long, got ${key.length}`);
    }

    return aes128EcbEncrypt(getTransportKey(keyIndex, transactionID, responseID), key);
};

const createScanRequestFrame = (transaction: number): Zcl.Frame =>
    Zcl.Frame.create(
        Zcl.FrameType.SPECIFIC,
        Zcl.Direction.CLIENT_TO_SERVER,
        true,
        undefined,
        0,
        "scanRequest",
        "touchlink",
        {transactionID: transaction, zigbeeInformation: 4, touchlinkInformation: 18},
        {},
    );

const createIdentifyRequestFrame = (transaction: number): Zcl.Frame =>
    Zcl.Frame.create(
        Zcl.FrameType.SPECIFIC,
        Zcl.Direction.CLIENT_TO_SERVER,
        true,
        undefined,
        0,
        "identifyRequest",
        "touchlink",
        {transactionID: transaction, duration: 65535},
        {},
    );

const createResetFactoryNewRequestFrame = (transaction: number): Zcl.Frame =>
    Zcl.Frame.create(
        Zcl.FrameType.SPECIFIC,
        Zcl.Direction.CLIENT_TO_SERVER,
        true,
        undefined,
        0,
        "resetToFactoryNew",
        "touchlink",
        {transactionID: transaction},
        {},
    );

const createNetworkJoinRouterFrame = (payload: {
    transactionID: number;
    extendedPANID: string;
    keyIndex: number;
    encryptedNetworkKey: Buffer;
    networkUpdateID: number;
    logicalChannel: number;
    panID: number;
    nwkAddr: number;
}): Zcl.Frame =>
    Zcl.Frame.create(
        Zcl.FrameType.SPECIFIC,
        Zcl.Direction.CLIENT_TO_SERVER,
        true,
        undefined,
        0,
        "networkJoinRouter",
        "touchlink",
        {
            ...payload,
            // The target is a router which is not address assignment capable, so no address / group ranges are handed out.
            groupIDsBegin: 0,
            groupIDsEnd: 0,
            freeNwkAddrRangeBegin: 0,
            freeNwkAddrRangeEnd: 0,
            freeGroupIDRangeBegin: 0,
            freeGroupIDRangeEnd: 0,
        },
        {},
    );

export class Touchlink {
    private adapter!: Adapter;
    private getNetworkInfo: () => Promise<TouchlinkNetworkInfo>;
    private locked = false;
    private onDeviceJoined: (payload: {ieeeAddr: string; networkAddress: number}) => Promise<void>;
    private payloadListener?: (payload: ZclPayload) => void;
    private pendingInvite?: PendingInvite;

    public constructor(
        adapter: Adapter,
        getNetworkInfo: () => Promise<TouchlinkNetworkInfo>,
        onDeviceJoined: (payload: {ieeeAddr: string; networkAddress: number}) => Promise<void>,
    ) {
        this.adapter = adapter;
        this.getNetworkInfo = getNetworkInfo;
        this.onDeviceJoined = onDeviceJoined;
    }

    async stop(): Promise<void> {
        const pending = this.pendingInvite;

        if (pending) {
            // ends a running invite
            pending.cancelled = true;
            pending.wake();
            this.pendingInvite = undefined;
        }

        if (this.locked) {
            if (!pending?.restored) {
                await this.restoreChannelInterPAN();
            }

            this.locked = false;
        }
    }

    public lock(lock: boolean): void {
        if (lock && this.locked) {
            throw new Error("Touchlink operation already in progress");
        }

        this.locked = lock;
    }

    private transactionNumber(): number {
        // Transaction ID 0 is invalid, range is 1 - 0xffffffff
        return 1 + Math.floor(Math.random() * 0xffffffff);
    }

    /** Random network address in the valid range (0x0001 - 0xfff7) which is not used by a known device. */
    private randomFreeNwkAddr(): number {
        for (let i = 0; i < 100; i++) {
            const nwkAddr = 1 + Math.floor(Math.random() * 0xfff7);

            if (Device.byNetworkAddress(nwkAddr, true) === undefined) {
                return nwkAddr;
            }
        }

        throw new Error("Failed to find a free network address");
    }

    /** Called by the controller for every received touchlink cluster payload. */
    public onZclPayload(payload: ZclPayload): void {
        this.payloadListener?.(payload);
    }

    public async setChannelInterPAN(channel: number): Promise<void> {
        logger.info(`Set InterPAN channel to '${channel}'`, NS);
        await this.adapter.setChannelInterPAN(channel);
    }

    public async restoreChannelInterPAN(): Promise<void> {
        logger.info("Restore InterPAN channel", NS);
        await this.adapter.restoreChannelInterPAN();
    }

    public async scan(): Promise<{ieeeAddr: string; channel: number}[]> {
        this.lock(true);
        const result = [];

        try {
            for (const channel of scanChannels) {
                await this.setChannelInterPAN(channel);

                try {
                    // TODO: multiple responses are not handled yet.
                    const response = await this.adapter.sendZclFrameInterPANBroadcast(createScanRequestFrame(this.transactionNumber()), 500, false);
                    logger.debug(`Got scan response on channel '${channel}' of '${response.address}'`, NS);
                    assertString(response.address);
                    result.push({ieeeAddr: response.address, channel});
                } catch (error) {
                    logger.warning(`Scan request failed or was not answered: '${error}'`, NS);
                }
            }
        } finally {
            await this.restoreChannelInterPAN();
            this.lock(false);
        }

        return result;
    }

    public async identify(ieeeAddr: string, channel: number): Promise<void> {
        this.lock(true);

        try {
            const transaction = this.transactionNumber();

            await this.setChannelInterPAN(channel);

            await this.adapter.sendZclFrameInterPANBroadcast(createScanRequestFrame(transaction), 500, false);
            logger.debug(`Got scan response on channel '${channel}'`, NS);

            logger.debug(`Identifying '${ieeeAddr}'`, NS);
            await this.adapter.sendZclFrameInterPANToIeeeAddr(createIdentifyRequestFrame(transaction), ieeeAddr);
        } finally {
            await this.restoreChannelInterPAN();
            this.lock(false);
        }
    }

    /**
     * Invite a (factory new) router into the network of the coordinator by sending it a Touchlink `networkJoinRouter`
     * request, same as e.g. IKEA remotes do. Resolves once the device is confirmed on the network (device announce
     * or IEEE address response), it is then handed to the controller (`onDeviceJoined`), which also interviews it
     * (not awaited here). The hand-over is always after the InterPAN channel was restored, an earlier announce is
     * only remembered until then.
     * @param ieeeAddr IEEE address of the device, from a previous `scan()`
     * @param channel Channel the device was found on, from a previous `scan()`
     */
    public async invite(ieeeAddr: string, channel: number): Promise<void> {
        // Done before taking the lock and touching the radio, to send the join request as soon as possible after the scan.
        const network = await this.getNetworkInfo();

        this.lock(true);

        const target = ieeeAddr.toLowerCase();
        let pending: PendingInvite | undefined;
        let accepted = false;

        try {
            try {
                const transaction = this.transactionNumber();

                await this.setChannelInterPAN(channel);

                const scanResponse = await this.scanForInvite(ieeeAddr, target, channel, transaction);
                const {responseID, keyBitmask, touchlinkInformation} = scanResponse;
                const keyIndex = selectKeyIndex(keyBitmask);
                const nwkAddr = this.randomFreeNwkAddr();
                const factoryNew = (touchlinkInformation & 1) !== 0;

                logger.info(`Inviting '${ieeeAddr}' with key index '${keyIndex}' and network address '${nwkAddr}' (factory new: ${factoryNew})`, NS);

                const joinFrame = createNetworkJoinRouterFrame({
                    transactionID: transaction,
                    extendedPANID: network.extendedPanID,
                    keyIndex,
                    encryptedNetworkKey: encryptNetworkKey(network.networkKey, keyIndex, transaction, responseID),
                    // TODO: not all adapters can provide the actual network update ID (e.g. Z-Stack always returns 0)
                    networkUpdateID: network.nwkUpdateID,
                    logicalChannel: network.channel,
                    panID: network.panID,
                    nwkAddr,
                });

                // From here on the device can show up in the network (announce), before we even get the join response.
                pending = this.createPendingInvite(target, nwkAddr);
                this.pendingInvite = pending;

                // Start listening before sending, the response can arrive immediately.
                // No adapter has a wait mechanism for a unicast InterPAN response, so listen to the zclPayload events (forwarded
                // by the controller) instead. Adapters which don't emit it for InterPAN responses just run into the timeout.
                let timer: NodeJS.Timeout | undefined;
                const joinResponse = new Promise<number | undefined>((resolve) => {
                    timer = setTimeout(() => resolve(undefined), INVITE_RESPONSE_TIMEOUT);
                    this.payloadListener = (payload) => {
                        if (String(payload.address).toLowerCase() !== target) {
                            return;
                        }

                        try {
                            const frame = Zcl.Frame.fromBuffer(payload.clusterID, payload.header, payload.data, {});

                            if (frame.command.name === "networkJoinRouter" && frame.payload.transactionID === transaction) {
                                resolve(frame.payload.status);
                            }
                        } catch {
                            // not a valid frame, ignore
                        }
                    };
                });

                try {
                    await this.adapter.sendZclFrameInterPANToIeeeAddr(joinFrame, ieeeAddr);
                    const status = await joinResponse;

                    if (status === undefined) {
                        logger.warning(`No response to Touchlink join request of '${ieeeAddr}', it should still join the network`, NS);
                    } else if (status !== 0) {
                        throw new Error(`Touchlink invite of '${ieeeAddr}' failed: device rejected the join request with status '${status}'`);
                    } else {
                        accepted = true;
                        logger.debug(`Touchlink join request of '${ieeeAddr}' accepted`, NS);
                    }
                } finally {
                    clearTimeout(timer);
                }
            } finally {
                this.payloadListener = undefined;
                await this.restoreChannelInterPAN();

                if (pending) {
                    pending.restored = true;
                }
            }

            // Radio is back on the network channel. An announce which came in before that was only remembered, because the
            // interview fails while the InterPAN mode is still active, so hand it over now.
            if (pending.announced && !pending.cancelled) {
                this.handOver(pending, pending.announced.networkAddress, pending.announced.via);
            }

            // Check that the device really made it into the network.
            await this.confirmInvite(ieeeAddr, pending, accepted);
        } finally {
            this.pendingInvite = undefined;
            this.lock(false);
        }
    }

    /**
     * Scan until the target answers. Several devices can answer a scan, but the broadcast only returns the first one,
     * so all scan responses are collected from the zclPayload events as well.
     */
    private async scanForInvite(ieeeAddr: string, target: string, channel: number, transaction: number): Promise<InviteScanResponse> {
        const others = new Set<string>();
        let targetResponse: InviteScanResponse | undefined;
        let othersThisAttempt = 0;

        const onPayload = (payload: ZclPayload): void => {
            try {
                const frame = Zcl.Frame.fromBuffer(payload.clusterID, payload.header, payload.data, {});

                if (frame.command.name !== "scanResponse" || frame.payload.transactionID !== transaction) {
                    return;
                }

                const address = String(payload.address).toLowerCase();

                if (address === target) {
                    // The target generates a new response ID for every response, only the latest one is valid.
                    targetResponse = frame.payload as InviteScanResponse;
                } else {
                    othersThisAttempt++;
                    others.add(String(payload.address));
                }
            } catch {
                // not a valid frame, ignore
            }
        };

        this.payloadListener = onPayload;

        for (let attempt = 1; attempt <= INVITE_SCAN_ATTEMPTS && !targetResponse; attempt++) {
            othersThisAttempt = 0;

            try {
                onPayload(await this.adapter.sendZclFrameInterPANBroadcast(createScanRequestFrame(transaction), INVITE_SCAN_TIMEOUT, false));
            } catch (error) {
                logger.debug(`Scan request ${attempt}/${INVITE_SCAN_ATTEMPTS} failed or was not answered: '${error}'`, NS);
            }

            if (!targetResponse && othersThisAttempt > 0) {
                // The broadcast returns on the first response, which was not the target. Give it some time to answer as well.
                logger.debug(`Scan request ${attempt}/${INVITE_SCAN_ATTEMPTS} was answered by another device, waiting for the target`, NS);
                await new Promise<void>((resolve) => {
                    setTimeout(resolve, INVITE_TARGET_GRACE);
                });
            }
        }

        if (!targetResponse) {
            if (others.size === 0) {
                throw new Error(
                    `Touchlink invite of '${ieeeAddr}' failed: no scan response on channel '${channel}', move closer to the device and retry`,
                );
            }

            throw new Error(
                `Touchlink invite of '${ieeeAddr}' failed: scan response was sent by '${[...others].join("', '")}', move closer to the device or retry`,
            );
        }

        return targetResponse;
    }

    private createPendingInvite(ieeeAddr: string, nwkAddr: number): PendingInvite {
        let wake!: () => void;
        const woken = new Promise<void>((resolve) => {
            wake = resolve;
        });

        return {ieeeAddr, nwkAddr, joined: false, cancelled: false, restored: false, wake, woken};
    }

    /** Wait for `milliseconds`, ends early when the pending invite is confirmed or cancelled. */
    private async waitPendingInvite(pending: PendingInvite, milliseconds: number): Promise<void> {
        let timer: NodeJS.Timeout | undefined;

        await Promise.race([
            new Promise<void>((resolve) => {
                timer = setTimeout(resolve, milliseconds);
            }),
            pending.woken,
        ]);
        clearTimeout(timer);
    }

    /** The invited device is confirmed on the network, hand it over once the channel is restored (only once per invite). */
    private confirmJoined(pending: PendingInvite, networkAddress: number, via: string): void {
        if (pending.joined || pending.cancelled) {
            return;
        }

        if (!pending.restored) {
            // Still in InterPAN mode, the interview would fail. Remember it, `invite` hands it over after the restore.
            pending.announced = {networkAddress, via};

            return;
        }

        this.handOver(pending, networkAddress, via);
    }

    /** Hand the invited device to the controller, only once per invite. */
    private handOver(pending: PendingInvite, networkAddress: number, via: string): void {
        pending.joined = true;
        pending.wake();
        logger.info(`Invited device '${pending.ieeeAddr}' is on the network with address '${networkAddress}' (${via})`, NS);

        // Not awaited, this includes the interview.
        this.onDeviceJoined({ieeeAddr: pending.ieeeAddr, networkAddress}).catch((error) => {
            logger.error(`Failed to process invited device '${pending.ieeeAddr}': ${error}`, NS);
        });
    }

    /** Called by the controller for a device announce of a device which is not in the database. Returns true if it is the invited device. */
    public onUnknownDeviceAnnounce(ieeeAddr: string, networkAddress: number): boolean {
        const pending = this.pendingInvite;

        if (!pending || ieeeAddr.toLowerCase() !== pending.ieeeAddr) {
            return false;
        }

        this.confirmJoined(pending, networkAddress, "device announce");

        return true;
    }

    private async probeInvite(ieeeAddr: string, pending: PendingInvite, attempt: number): Promise<void> {
        try {
            const clusterId = Zdo.ClusterId.IEEE_ADDRESS_REQUEST;
            const zdoPayload = Zdo.Buffalo.buildRequest(this.adapter.hasZdoMessageOverhead, clusterId, pending.nwkAddr, false, 0);
            const response = await this.adapter.sendZdo(ZSpec.BLANK_EUI64, pending.nwkAddr, clusterId, zdoPayload, false);

            if (!Zdo.Buffalo.checkStatus<Zdo.ClusterId.IEEE_ADDRESS_RESPONSE>(response)) {
                throw new Zdo.StatusError(response[0]);
            }

            if (response[1].eui64.toLowerCase() === pending.ieeeAddr) {
                this.confirmJoined(pending, response[1].nwkAddress, "IEEE address response");
            } else {
                logger.debug(`Network address '${pending.nwkAddr}' answered with '${response[1].eui64}', not the invited device`, NS);
            }
        } catch (error) {
            logger.debug(`Confirm request ${attempt}/${INVITE_CONFIRM_ATTEMPTS} of '${ieeeAddr}' failed: '${error}'`, NS);
        }
    }

    /**
     * The device announce can be missed (radio was still in InterPAN mode), so actively ask the assigned network
     * address for its IEEE address, same as `Controller.identifyUnknownDevice`.
     */
    private async confirmInvite(ieeeAddr: string, pending: PendingInvite, accepted: boolean): Promise<void> {
        for (let attempt = 1; attempt <= INVITE_CONFIRM_ATTEMPTS; attempt++) {
            if (pending.cancelled) {
                throw new Error(`Touchlink invite of '${ieeeAddr}' aborted: stopped before the device showed up in the network`);
            }

            if (pending.joined) {
                return;
            }

            // Ends early on announce / stop, a late response is then ignored (`confirmJoined` only acts once).
            await Promise.race([this.probeInvite(ieeeAddr, pending, attempt), pending.woken]);

            if (!pending.joined && !pending.cancelled && attempt < INVITE_CONFIRM_ATTEMPTS) {
                await this.waitPendingInvite(pending, INVITE_CONFIRM_INTERVAL);
            }
        }

        if (pending.cancelled) {
            throw new Error(`Touchlink invite of '${ieeeAddr}' aborted: stopped before the device showed up in the network`);
        }

        if (!pending.joined) {
            throw new Error(
                `Touchlink invite of '${ieeeAddr}' failed: the device ${accepted ? "accepted" : "did not answer"} the join request but did not show up in the network`,
            );
        }
    }

    public async factoryReset(ieeeAddr: string, channel: number): Promise<boolean> {
        this.lock(true);
        try {
            const transaction = this.transactionNumber();

            await this.setChannelInterPAN(channel);

            await this.adapter.sendZclFrameInterPANBroadcast(createScanRequestFrame(transaction), 500, false);
            logger.debug(`Got scan response on channel '${channel}'`, NS);

            logger.debug(`Identifying '${ieeeAddr}'`, NS);
            await this.adapter.sendZclFrameInterPANToIeeeAddr(createIdentifyRequestFrame(transaction), ieeeAddr);
            await wait(2000);

            logger.debug(`Reset to factory new '${ieeeAddr}'`, NS);
            await this.adapter.sendZclFrameInterPANToIeeeAddr(createResetFactoryNewRequestFrame(transaction), ieeeAddr);
        } finally {
            await this.restoreChannelInterPAN();
            this.lock(false);
        }

        return true;
    }

    public async factoryResetFirst(): Promise<boolean> {
        this.lock(true);
        let done = false;

        try {
            for (const channel of scanChannels) {
                await this.setChannelInterPAN(channel);

                try {
                    const transaction = this.transactionNumber();

                    const response = await this.adapter.sendZclFrameInterPANBroadcast(createScanRequestFrame(transaction), 500, false);
                    logger.debug(`Got scan response on channel '${channel}'`, NS);
                    assertString(response.address);

                    // Device answered (if not it will fall in the catch below),
                    // identify it (this will make e.g. the bulb flash)
                    logger.debug("Identifying", NS);
                    await this.adapter.sendZclFrameInterPANToIeeeAddr(createIdentifyRequestFrame(transaction), response.address);
                    await wait(2000);

                    logger.debug("Reset to factory new", NS);
                    await this.adapter.sendZclFrameInterPANToIeeeAddr(createResetFactoryNewRequestFrame(transaction), response.address);
                    done = true;
                } catch (error) {
                    logger.warning(`Scan request failed or was not answered: '${error}'`, NS);
                }

                if (done) break;
            }
        } finally {
            await this.restoreChannelInterPAN();
            this.lock(false);
        }

        return done;
    }
}

export default Touchlink;
