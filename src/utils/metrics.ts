import {EventEmitter} from "node:events";

export type SendStatus = "success" | "failure";

export interface AdapterSendZclUnicastPayload {
    ieeeAddr: string;
    status: SendStatus;
    durationSeconds: number;
}

export interface AdapterSendZdoPayload {
    ieeeAddr: string;
    clusterId: number;
    status: SendStatus;
    durationSeconds: number;
}

export interface AdapterSendZclGroupPayload {
    groupId: number;
    status: SendStatus;
    durationSeconds: number;
}

export interface AdapterSendZclBroadcastPayload {
    status: SendStatus;
    durationSeconds: number;
}

export interface AdapterRetryPayload {
    adapterType: string;
    ieeeAddr: string | undefined;
    reason: string;
}

export interface AdapterReceiveZclPayloadPayload {
    ieeeAddr: string | undefined;
    clusterID: number;
    wasBroadcast: boolean;
}

export interface AdapterReceiveZdoResponsePayload {
    clusterId: number;
}

/** The radio's verdict on one unicast send attempt, e.g. Z-Stack's `AF - dataConfirm`. */
export interface AdapterDataConfirmPayload {
    adapterType: string;
    ieeeAddr: string;
    /** `SUCCESS`, a stack-specific error name such as `MAC_NO_ACK`, or `TIMEOUT` when no confirm arrived. */
    status: string;
}

/** Depth of the adapter's send queue, observed as each unicast send starts. Includes the send itself. */
export interface AdapterSendQueueLengthPayload {
    adapterType: string;
    length: number;
}

export type RouteIndicationType = "source_route" | "many_to_one";

/** An unsolicited routing indication from the coordinator. */
export interface AdapterRouteIndicationPayload {
    adapterType: string;
    indicationType: RouteIndicationType;
    networkAddress: number;
    /** Only set when the indication carries it (many-to-one). */
    ieeeAddr: string | undefined;
    /** Number of relays on the recorded route; only set for source routes. */
    relayCount: number | undefined;
}

/** The adapter asked the stack to discover a route to a device. */
export interface AdapterRouteDiscoveryPayload {
    adapterType: string;
    networkAddress: number;
}

export interface RequestQueueLengthPayload {
    ieeeAddr: string;
    endpointId: number;
    length: number;
}

export enum MetricType {
    AdapterSendZclUnicast = 0,
    AdapterSendZdo = 1,
    AdapterSendZclGroup = 2,
    AdapterSendZclBroadcast = 3,
    AdapterRetry = 4,
    AdapterReceiveZclPayload = 5,
    AdapterReceiveZdoResponse = 6,
    RequestQueueLength = 7,
    AdapterDataConfirm = 8,
    AdapterSendQueueLength = 9,
    AdapterRouteIndication = 10,
    AdapterRouteDiscovery = 11,
}

export type MetricEvent =
    | ({type: MetricType.AdapterSendZclUnicast} & AdapterSendZclUnicastPayload)
    | ({type: MetricType.AdapterSendZdo} & AdapterSendZdoPayload)
    | ({type: MetricType.AdapterSendZclGroup} & AdapterSendZclGroupPayload)
    | ({type: MetricType.AdapterSendZclBroadcast} & AdapterSendZclBroadcastPayload)
    | ({type: MetricType.AdapterRetry} & AdapterRetryPayload)
    | ({type: MetricType.AdapterReceiveZclPayload} & AdapterReceiveZclPayloadPayload)
    | ({type: MetricType.AdapterReceiveZdoResponse} & AdapterReceiveZdoResponsePayload)
    | ({type: MetricType.RequestQueueLength} & RequestQueueLengthPayload)
    | ({type: MetricType.AdapterDataConfirm} & AdapterDataConfirmPayload)
    | ({type: MetricType.AdapterSendQueueLength} & AdapterSendQueueLengthPayload)
    | ({type: MetricType.AdapterRouteIndication} & AdapterRouteIndicationPayload)
    | ({type: MetricType.AdapterRouteDiscovery} & AdapterRouteDiscoveryPayload);

export interface MetricsEventMap {
    metric: [event: MetricEvent];
}

export const metrics = new EventEmitter<MetricsEventMap>();

/**
 * Times an async send operation and reports its outcome (success/failure) and duration in seconds,
 * regardless of whether it resolves or throws. Used to instrument adapter send calls for metrics.
 */
export async function instrumentSend<T>(fn: () => Promise<T>, record: (status: SendStatus, durationSeconds: number) => void): Promise<T> {
    const start = Date.now();
    try {
        const result = await fn();
        record("success", (Date.now() - start) / 1000);
        return result;
    } catch (e) {
        record("failure", (Date.now() - start) / 1000);
        throw e;
    }
}
