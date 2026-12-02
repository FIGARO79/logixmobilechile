import NetInfo from '@react-native-community/netinfo';
import client from '../api/client';

export interface InventoryStagePayload {
    stage?: number;
}

export interface W2WCountMutatedPayload {
    item_code?: string;
    stockroom?: string;
    counted_location?: string;
    stage?: number;
    counted_qty?: number;
    count_id?: number;
    username?: string;
}

type StageListener = (payload: InventoryStagePayload) => void;
type W2WCountListener = (payload: W2WCountMutatedPayload) => void;

const inventoryStageListeners = new Set<StageListener>();
const w2wCountListeners = new Set<W2WCountListener>();

let activeXhr: XMLHttpRequest | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectAttempt = 0;
let netInfoUnsubscribe: (() => void) | null = null;
let isNetworkConnected = true;

const BASE_RECONNECT_MS = 3000;
const MAX_RECONNECT_MS = 30000;

function hasActiveListeners(): boolean {
    return inventoryStageListeners.size > 0 || w2wCountListeners.size > 0;
}

function dispatchInventoryStageChanged(payload: InventoryStagePayload = {}): void {
    inventoryStageListeners.forEach((listener) => {
        try {
            listener(payload);
        } catch (err) {
            console.error('Error en listener inventory_stage_changed:', err);
        }
    });
}

function dispatchW2WCountMutated(payload: W2WCountMutatedPayload = {}): void {
    w2wCountListeners.forEach((listener) => {
        try {
            listener(payload);
        } catch (err) {
            console.error('Error en listener w2w_count_mutated:', err);
        }
    });
}

function processSseBlock(block: string): void {
    const lines = block.split(/\r?\n/);
    let eventName = 'message';
    const dataLines: string[] = [];

    for (const line of lines) {
        if (!line || line.startsWith(':')) continue;
        if (line.startsWith('event:')) {
            eventName = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trim());
        }
    }

    if (dataLines.length === 0) return;

    const rawData = dataLines.join('\n');
    let parsedData: Record<string, unknown> = {};
    try {
        const parsed = JSON.parse(rawData);
        if (parsed && typeof parsed === 'object') {
            parsedData =
                parsed.data && typeof parsed.data === 'object'
                    ? (parsed.data as Record<string, unknown>)
                    : (parsed as Record<string, unknown>);
        }
    } catch {
        // Ignorar payloads no JSON
    }

    if (eventName === 'inventory_stage_changed') {
        const rawStage = parsedData.stage;
        const stage =
            typeof rawStage === 'number'
                ? rawStage
                : typeof rawStage === 'string' && rawStage.trim() !== ''
                ? Number(rawStage)
                : undefined;
        dispatchInventoryStageChanged({
            stage: Number.isNaN(stage) ? undefined : stage,
        });
    } else if (eventName === 'w2w_count_mutated') {
        dispatchW2WCountMutated({
            item_code:
                typeof parsedData.item_code === 'string'
                    ? parsedData.item_code
                    : undefined,
            stockroom:
                typeof parsedData.stockroom === 'string'
                    ? parsedData.stockroom
                    : undefined,
            counted_location:
                typeof parsedData.counted_location === 'string'
                    ? parsedData.counted_location
                    : undefined,
            stage:
                typeof parsedData.stage === 'number'
                    ? parsedData.stage
                    : undefined,
            counted_qty:
                typeof parsedData.counted_qty === 'number'
                    ? parsedData.counted_qty
                    : undefined,
            count_id:
                typeof parsedData.count_id === 'number'
                    ? parsedData.count_id
                    : undefined,
            username:
                typeof parsedData.username === 'string'
                    ? parsedData.username
                    : undefined,
        });
    }
}

function clearReconnectTimer(): void {
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
}

function scheduleReconnect(): void {
    if (!hasActiveListeners() || !isNetworkConnected) return;
    if (reconnectTimer) return;

    const delay = Math.min(
        BASE_RECONNECT_MS * Math.pow(2, reconnectAttempt),
        MAX_RECONNECT_MS
    );
    reconnectAttempt = Math.min(reconnectAttempt + 1, 5);

    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (hasActiveListeners() && isNetworkConnected) {
            connectStream();
        }
    }, delay);
}

function closeStream(): void {
    clearReconnectTimer();
    if (activeXhr) {
        const xhr = activeXhr;
        activeXhr = null;
        xhr.onprogress = null;
        xhr.onerror = null;
        xhr.onreadystatechange = null;
        try {
            xhr.abort();
        } catch {
            // Ignorar error al abortar
        }
    }
}

function connectStream(): void {
    if (activeXhr || !hasActiveListeners() || !isNetworkConnected) return;

    const baseURL = (client.defaults.baseURL || '').replace(/\/+$/, '');
    if (!baseURL) return;

    const xhr = new XMLHttpRequest();
    activeXhr = xhr;

    let processedLength = 0;
    let buffer = '';

    xhr.open('GET', `${baseURL}/api/events/stream`, true);
    xhr.withCredentials = true;
    xhr.setRequestHeader('Accept', 'text/event-stream');
    xhr.setRequestHeader('Cache-Control', 'no-cache');

    xhr.onprogress = () => {
        if (activeXhr !== xhr) return;
        const text = xhr.responseText || '';
        if (text.length <= processedLength) return;

        reconnectAttempt = 0;
        const chunk = text.slice(processedLength);
        processedLength = text.length;
        buffer += chunk;

        const parts = buffer.split(/\r?\n\r?\n/);
        buffer = parts.pop() || '';
        for (const block of parts) {
            if (block.trim()) {
                processSseBlock(block);
            }
        }
    };

    xhr.onerror = () => {
        if (activeXhr !== xhr) return;
        activeXhr = null;
        scheduleReconnect();
    };

    xhr.onreadystatechange = () => {
        if (activeXhr !== xhr) return;
        if (xhr.readyState === 4) {
            activeXhr = null;
            if (hasActiveListeners()) {
                scheduleReconnect();
            }
        }
    };

    try {
        xhr.send();
    } catch {
        activeXhr = null;
        scheduleReconnect();
    }
}

function ensureConnections(): void {
    if (!netInfoUnsubscribe) {
        netInfoUnsubscribe = NetInfo.addEventListener((state) => {
            const connected = Boolean(state.isConnected);
            const wasDisconnected = !isNetworkConnected && connected;
            isNetworkConnected = connected;

            if (!connected) {
                closeStream();
            } else if (wasDisconnected && hasActiveListeners()) {
                reconnectAttempt = 0;
                clearReconnectTimer();
                connectStream();
            }
        });
    }
    connectStream();
}

function teardownIfIdle(): void {
    if (hasActiveListeners()) return;
    closeStream();
    if (netInfoUnsubscribe) {
        netInfoUnsubscribe();
        netInfoUnsubscribe = null;
    }
}

export function subscribeInventoryStageChanged(
    listener: StageListener
): () => void {
    inventoryStageListeners.add(listener);
    ensureConnections();

    return () => {
        inventoryStageListeners.delete(listener);
        teardownIfIdle();
    };
}

export function subscribeW2WCountMutated(
    listener: W2WCountListener
): () => void {
    w2wCountListeners.add(listener);
    ensureConnections();

    return () => {
        w2wCountListeners.delete(listener);
        teardownIfIdle();
    };
}

export function notifyW2WCountMutated(
    payload: W2WCountMutatedPayload = {}
): void {
    dispatchW2WCountMutated(payload);
}
