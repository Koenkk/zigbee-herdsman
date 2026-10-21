// biome-ignore assist/source/organizeImports: mock
import {emitSerialPortData, mockNativeSerialPortOpen, scheduleSerialPortData} from "../mockSerialPort";

import {afterEach, beforeEach, describe, expect, test, vi} from "vitest";
import {AdapterTransport} from "../../src/adapter/transport";
import {flushPromises} from "../testUtils";

type Listener = (...args: unknown[]) => void;

const {Socket, getSocket, setSocketAutoConnect, mockPlatform} = vi.hoisted(() => {
    class FakeSocket {
        private listeners = new Map<string, Set<Listener>>();

        on(event: string, listener: Listener): this {
            let listeners = this.listeners.get(event);

            if (!listeners) {
                listeners = new Set();

                this.listeners.set(event, listeners);
            }

            listeners.add(listener);

            return this;
        }

        once(event: string, listener: Listener): this {
            const wrapperListener: Listener = (...args) => {
                this.removeListener(event, wrapperListener);
                listener(...args);
            };

            return this.on(event, wrapperListener);
        }

        removeListener(event: string, listener: Listener): this {
            this.listeners.get(event)?.delete(listener);

            return this;
        }

        removeAllListeners(event?: string): this {
            if (event) {
                this.listeners.delete(event);
            } else {
                this.listeners.clear();
            }

            return this;
        }

        emit(event: string, ...args: unknown[]): boolean {
            const listeners = this.listeners.get(event);

            if (!listeners) {
                return false;
            }

            for (const listener of [...listeners]) {
                listener(...args);
            }

            return true;
        }

        setNoDelay = vi.fn((_noDelay?: boolean) => {
            return this;
        });

        setKeepAlive = vi.fn((_enable?: boolean, _initialDelay?: number, _interval?: number, _count?: number) => {
            return this;
        });

        connect = vi.fn((_port: number, _host: string) => {
            if (socketAutoConnect) {
                queueMicrotask(() => {
                    this.emit("connect");
                });
            }

            return this;
        });

        destroy = vi.fn((_error?: Error) => {
            queueMicrotask(() => {
                this.emit("close");
            });

            return this;
        });

        write = vi.fn().mockReturnValue(false);
    }

    let socket: FakeSocket;
    let socketAutoConnect = true;

    return {
        Socket: vi.fn(() => {
            socket = new FakeSocket();

            return socket;
        }),
        getSocket: () => socket,
        setSocketAutoConnect: (autoConnect: boolean) => {
            socketAutoConnect = autoConnect;
        },
        mockPlatform: vi.fn(() => "linux"),
    };
});

vi.mock("node:net", async (importOriginal) => {
    const actual = await importOriginal<typeof import("node:net")>();

    return {
        ...actual,
        Socket,
    };
});

vi.mock("node:os", async (importOriginal) => {
    const actual = await importOriginal<typeof import("node:os")>();

    return {
        ...actual,
        platform: mockPlatform,
    };
});

describe("Adapter transport", () => {
    describe("serial port", () => {
        const ADAPTER_PATH = "/dev/ttyACM0";
        let transport: AdapterTransport;

        beforeEach(() => {
            transport = new AdapterTransport({path: ADAPTER_PATH, baudRate: 100, rtscts: true});
        });

        afterEach(async () => {
            await transport.close();
        });

        test("opens and closes", async () => {
            const transportOpenSpy = vi.spyOn(transport, "open");
            const transportCloseSpy = vi.spyOn(transport, "close");
            const emitSpy = vi.spyOn(transport, "emit");

            await transport.open();

            expect(transport.isOpen).toStrictEqual(true);
            expect(transport.isSerial).toStrictEqual(true);

            const closeSpy = vi.spyOn(transport.serialPortInstance!, "close");

            await transport.close();

            expect(emitSpy).toHaveBeenCalledTimes(0);
            expect(transportOpenSpy).toHaveBeenCalledTimes(1);
            expect(transportCloseSpy).toHaveBeenCalledTimes(1);
            expect(closeSpy).toHaveBeenCalledTimes(1);
            expect(transport.isOpen).toStrictEqual(false);
            expect(transport.isOpening).toStrictEqual(false);
            expect(transport.isClosing).toStrictEqual(false);
            expect(transport.rtscts).toStrictEqual(true);
            expect(transport.serialPortInstance).toStrictEqual(undefined);
        });

        test("opens with no flow", async () => {
            transport = new AdapterTransport({path: ADAPTER_PATH, baudRate: 100});
            const transportOpenSpy = vi.spyOn(transport, "open");
            const transportCloseSpy = vi.spyOn(transport, "close");

            await transport.open(true);

            expect(transport.isOpen).toStrictEqual(true);

            await transport.close();

            expect(transportOpenSpy).toHaveBeenCalledTimes(1);
            expect(transportCloseSpy).toHaveBeenCalledTimes(1);
            expect(transport.isOpen).toStrictEqual(false);
            expect(transport.rtscts).toStrictEqual(false);
        });

        test("opens on win32 - hupcl=false", async () => {
            mockPlatform.mockImplementationOnce(() => "win32");

            const transportOpenSpy = vi.spyOn(transport, "open");
            const transportCloseSpy = vi.spyOn(transport, "close");

            await transport.open(true);

            expect(transport.isOpen).toStrictEqual(true);

            await transport.close();

            expect(transportOpenSpy).toHaveBeenCalledTimes(1);
            expect(transportCloseSpy).toHaveBeenCalledTimes(1);
            expect(transport.isOpen).toStrictEqual(false);
        });

        test("closes when opening while already opened", async () => {
            const transportOpenSpy = vi.spyOn(transport, "open");
            const transportCloseSpy = vi.spyOn(transport, "close");

            await transport.open();

            expect(transport.isOpen).toStrictEqual(true);
            expect(transportOpenSpy).toHaveBeenCalledTimes(1);

            await transport.open();

            expect(transport.isOpen).toStrictEqual(true);
            expect(transportCloseSpy).toHaveBeenCalledTimes(1);

            await transport.close();

            expect(transportOpenSpy).toHaveBeenCalledTimes(2);
            expect(transportCloseSpy).toHaveBeenCalledTimes(2);
            expect(transport.isOpen).toStrictEqual(false);
        });

        test("writes", async () => {
            await transport.open();

            const writeSpy = vi.spyOn(transport.serialPortInstance!, "write");

            await transport.write(Buffer.from([0x01]));

            expect(writeSpy).toHaveBeenCalledTimes(1);
            expect(writeSpy).toHaveBeenNthCalledWith(1, Buffer.from([0x01]));
        });

        test("emits data", async () => {
            await transport.open();

            const emitSpy = vi.spyOn(transport, "emit");

            await emitSerialPortData(Buffer.from([0x01]));

            expect(emitSpy).toHaveBeenCalledTimes(1);
            expect(emitSpy).toHaveBeenNthCalledWith(1, "data", Buffer.from([0x01]));
        });

        test("writes DTR", async () => {
            await transport.open();

            const writeDataTerminalReadySpy = vi.spyOn(transport.serialPortInstance!, "writeDataTerminalReady");

            await transport.writeDataTerminalReady(true);

            expect(writeDataTerminalReadySpy).toHaveBeenCalledTimes(1);
            expect(writeDataTerminalReadySpy).toHaveBeenNthCalledWith(1, true);
        });

        test("writes RTS", async () => {
            await transport.open();

            const writeRequestToSend = vi.spyOn(transport.serialPortInstance!, "writeRequestToSend");

            await transport.writeRequestToSend(true);

            expect(writeRequestToSend).toHaveBeenCalledTimes(1);
            expect(writeRequestToSend).toHaveBeenNthCalledWith(1, true);
        });

        test("port closes in background", async () => {
            await transport.open();

            const emitSpy = vi.spyOn(transport, "emit");

            scheduleSerialPortData(new Error("closed"));
            await transport.serialPortInstance!.write(Buffer.alloc(1));
            await flushPromises();

            expect(emitSpy).toHaveBeenCalledTimes(1);
            expect(emitSpy).toHaveBeenNthCalledWith(1, "close", new Error("closed"));
            expect(transport.serialPortInstance).toStrictEqual(undefined);
        });

        test("throws when unable to open", async () => {
            console.log(mockNativeSerialPortOpen.mock.calls);
            mockNativeSerialPortOpen.mockRejectedValueOnce(new Error("failed to open"));
            const p = transport.open();

            await expect(p).rejects.toThrow("failed to open");

            expect(mockNativeSerialPortOpen).toHaveBeenCalledTimes(1);
            expect(transport.serialPortInstance).toStrictEqual(undefined);
            expect(transport.isOpen).toStrictEqual(false);
            expect(transport.isOpening).toStrictEqual(false);
            expect(transport.isClosing).toStrictEqual(false);
        });

        test("throws when unable to close", async () => {
            await transport.open();

            const closeSpy = vi.spyOn(transport.serialPortInstance!, "close").mockImplementationOnce(() => {
                throw new Error("failed to close");
            });

            await expect(transport.close()).rejects.toThrow("failed to close");

            expect(closeSpy).toHaveBeenCalledTimes(1);
            expect(transport.serialPortInstance).toStrictEqual(undefined);
            expect(transport.isOpen).toStrictEqual(false);
            expect(transport.isOpening).toStrictEqual(false);
            expect(transport.isClosing).toStrictEqual(false);
        });

        test("throws when unable to write", async () => {
            await transport.open();

            const setSpy = vi.spyOn(transport.serialPortInstance!, "write").mockImplementationOnce((_level) => {
                throw new Error("failed to write");
            });

            await expect(transport.write(Buffer.alloc(1))).rejects.toThrow(new Error("failed to write"));

            await transport.close();

            expect(setSpy).toHaveBeenCalledTimes(1);
            expect(transport.isOpen).toStrictEqual(false);
            expect(transport.isOpening).toStrictEqual(false);
            expect(transport.isClosing).toStrictEqual(false);
        });

        test("throws when trying to write while closed", async () => {
            expect(transport.isOpen).toStrictEqual(false);
            await expect(transport.write(Buffer.from([0x01]))).rejects.toThrow("Cannot write while transport is closed");
        });

        test("throws when trying to set while closed", async () => {
            await expect(transport.writeDataTerminalReady(true)).rejects.toThrow("Cannot write DTR while serial transport is closed");
            await expect(transport.writeRequestToSend(true)).rejects.toThrow("Cannot write RTS while serial transport is closed");
        });

        test("throws when unable to write DTR", async () => {
            await transport.open();

            const setSpy = vi.spyOn(transport.serialPortInstance!, "writeDataTerminalReady").mockImplementationOnce((_level) => {
                throw new Error("failed to write DTR");
            });

            await expect(transport.writeDataTerminalReady(true)).rejects.toThrow("failed to write DTR");

            await transport.close();

            expect(setSpy).toHaveBeenCalledTimes(1);
            expect(transport.isOpen).toStrictEqual(false);
            expect(transport.isOpening).toStrictEqual(false);
            expect(transport.isClosing).toStrictEqual(false);
        });

        test("throws when unable to write RTS", async () => {
            await transport.open();

            const setSpy = vi.spyOn(transport.serialPortInstance!, "writeRequestToSend").mockImplementationOnce((_level) => {
                throw new Error("failed to write RTS");
            });

            await expect(transport.writeRequestToSend(true)).rejects.toThrow("failed to write RTS");

            await transport.close();

            expect(setSpy).toHaveBeenCalledTimes(1);
            expect(transport.isOpen).toStrictEqual(false);
            expect(transport.isOpening).toStrictEqual(false);
            expect(transport.isClosing).toStrictEqual(false);
        });
    });

    describe("socket", () => {
        const ADAPTER_PATH = "tcp://192.168.1.2:3456";
        let transport: AdapterTransport;

        beforeEach(() => {
            setSocketAutoConnect(true);

            transport = new AdapterTransport({path: ADAPTER_PATH});
        });

        afterEach(() => {});

        test("opens and closes", async () => {
            const transportOpenSpy = vi.spyOn(transport, "open");
            const transportCloseSpy = vi.spyOn(transport, "close");
            const emitSpy = vi.spyOn(transport, "emit");

            await transport.open();

            expect(transport.isOpen).toStrictEqual(true);
            expect(transport.isSerial).toStrictEqual(false);

            const removeAllListenersSpy = vi.spyOn(transport.socketInstance!, "removeAllListeners");
            const destroySpy = vi.spyOn(transport.socketInstance!, "destroy");

            await transport.close();

            expect(emitSpy).toHaveBeenCalledTimes(0);
            expect(transportOpenSpy).toHaveBeenCalledTimes(1);
            expect(transportCloseSpy).toHaveBeenCalledTimes(1);
            expect(removeAllListenersSpy).toHaveBeenCalledTimes(1);
            expect(destroySpy).toHaveBeenCalledTimes(1);
            expect(transport.isOpen).toStrictEqual(false);
            expect(transport.isOpening).toStrictEqual(false);
            expect(transport.isClosing).toStrictEqual(false);
            expect(transport.socketInstance).toStrictEqual(undefined);
        });

        test("closes when opening while already opened", async () => {
            const transportOpenSpy = vi.spyOn(transport, "open");
            const transportCloseSpy = vi.spyOn(transport, "close");

            await transport.open();

            expect(transport.isOpen).toStrictEqual(true);
            expect(transportOpenSpy).toHaveBeenCalledTimes(1);

            await transport.open();

            expect(transport.isOpen).toStrictEqual(true);
            expect(transportCloseSpy).toHaveBeenCalledTimes(1);

            await transport.close();

            expect(transportOpenSpy).toHaveBeenCalledTimes(2);
            expect(transportCloseSpy).toHaveBeenCalledTimes(2);
            expect(transport.isOpen).toStrictEqual(false);
        });

        test("writes", async () => {
            await transport.open();

            const writeSpy = vi.spyOn(transport.socketInstance!, "write");

            await transport.write(Buffer.from([0x01]));

            expect(writeSpy).toHaveBeenCalledTimes(1);
            expect(writeSpy).toHaveBeenNthCalledWith(1, Buffer.from([0x01]));
        });

        test("emits data", async () => {
            await transport.open();

            const emitSpy = vi.spyOn(transport, "emit");

            transport.socketInstance!.emit("data", Buffer.from([0x01]));

            expect(emitSpy).toHaveBeenCalledTimes(1);
            expect(emitSpy).toHaveBeenNthCalledWith(1, "data", Buffer.from([0x01]));
        });

        test("port closes in background", async () => {
            await transport.open();

            const emitSpy = vi.spyOn(transport, "emit");
            const socketEmitSpy = vi.spyOn(transport.socketInstance!, "emit");

            transport.socketInstance!.emit("close");
            await flushPromises();

            expect(emitSpy).toHaveBeenCalledTimes(1);
            expect(emitSpy).toHaveBeenNthCalledWith(1, "close", undefined);
            expect(socketEmitSpy).toHaveBeenCalledTimes(1);
            expect(socketEmitSpy).toHaveBeenNthCalledWith(1, "close");
            expect(transport.socketInstance).toStrictEqual(undefined);
        });

        test("throws when unable to open", async () => {
            setSocketAutoConnect(false);
            const p = transport.open();
            await vi.dynamicImportSettled();

            getSocket().emit("error", new Error("failed to open"));
            await expect(p).rejects.toThrow("failed to open");

            expect(transport.socketInstance).toStrictEqual(undefined);
            expect(transport.isOpen).toStrictEqual(false);
            expect(transport.isOpening).toStrictEqual(false);
            expect(transport.isClosing).toStrictEqual(false);
        });

        test("throws when unable to close", async () => {
            await transport.open();

            const removeAllListenersSpy = vi.spyOn(transport.socketInstance!, "removeAllListeners");
            const destroySpy = vi.spyOn(transport.socketInstance!, "destroy").mockImplementationOnce(() => {
                throw new Error("failed to destroy");
            });

            await expect(transport.close()).rejects.toThrow("failed to destroy");

            expect(removeAllListenersSpy).toHaveBeenCalledTimes(1);
            expect(destroySpy).toHaveBeenCalledTimes(1);
            expect(transport.socketInstance).toStrictEqual(undefined);
            expect(transport.isOpen).toStrictEqual(false);
            expect(transport.isOpening).toStrictEqual(false);
            expect(transport.isClosing).toStrictEqual(false);
        });

        test("throws when trying to write while closed", async () => {
            expect(transport.isOpen).toStrictEqual(false);
            await expect(transport.write(Buffer.from([0x01]))).rejects.toThrow("Cannot write while transport is closed");
        });

        test("throws when trying to use serial op", async () => {
            await transport.open();
            await expect(transport.writeDataTerminalReady(true)).rejects.toThrow("Cannot write DTR while serial transport is closed");
            await expect(transport.writeRequestToSend(true)).rejects.toThrow("Cannot write RTS while serial transport is closed");
        });
    });

    test("throws when path missing", async () => {
        const transport = new AdapterTransport({});

        await expect(transport.open()).rejects.toThrow("Cannot open transport without a path");
    });
});
