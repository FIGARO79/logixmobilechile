import React, {
    useState,
    useRef,
    useEffect,
    useCallback,
    useContext,
} from 'react';
import {
    View,
    Text,
    TextInput,
    TouchableOpacity,
    StyleSheet,
    ActivityIndicator,
    Alert,
    KeyboardAvoidingView,
    Platform,
    ScrollView,
    FlatList,
    Vibration,
    Modal,
    AppState,
    BackHandler,
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { isAxiosError } from 'axios';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import Icon from 'react-native-vector-icons/MaterialCommunityIcons';
import client from '../api/client';
import { SyncContext } from '../context/SyncContext';
import { getPendingW2WKeys, queueRequest } from '../utils/syncManager';
import eventEmitter, { EVENTS } from '../utils/events';
import ScannerModal from './ScannerModal';
import useDataWedge from '../hooks/useDataWedge';
import { parseBarcode } from '../utils/barcodeParser';
import fluent from '../theme/fluent';
import {
    subscribeInventoryStageChanged,
    subscribeW2WCountMutated,
} from '../utils/realtimeEvents';
import type { RootStackParamList } from '../navigation/AppNavigator';

interface W2WSession {
    id?: number;
    session_id?: number;
    user_username?: string;
    stockroom?: string;
}

interface W2WStockroomsResponse {
    stockrooms?: string[];
    all_stockrooms?: string[];
    assigned_stockrooms?: string[];
    assigned_zones?: string[];
    allowed_bins_by_stockroom?: Record<string, string[]>;
    valid_bins_by_stockroom?: Record<string, string[]>;
    valid_bins?: string[];
    stages_by_stockroom?: Record<string, number>;
}

interface W2WItemData {
    item_code: string;
    description?: string;
    bin_location?: string;
    stock_unit?: string;
    issue_unit?: string;
    system_qty?: number;
    c1?: number | null;
    c2?: number | null;
    c3?: number | null;
    in_master?: boolean;
    in_wms_master?: boolean;
    source?: '250' | 'wms_master' | 'uncatalogued';
    is_recounted?: boolean;
    counted_qty_in_stage?: number;
}

interface RecentW2WCount {
    id: number;
    item_code: string;
    counted_location: string;
    counted_qty: number;
    description: string;
    time: string;
    offline?: boolean;
}

interface CachedW2WState {
    stage: number;
    activeSession: W2WSession | null;
    activeSessionId: number | null;
}

interface CountedItemRecord {
    item_code: string;
    counted_location: string;
    counted_qty: number;
    description: string;
    bin_location_system: string;
    timestamp: string;
    session_id: number | null;
    stage?: number;
}

interface DuplicateCountPrompt {
    item_code: string;
    counted_location: string;
    previous_qty: number;
    description: string;
    bin_location_system: string;
    existing_username?: string;
    stage?: number;
    attempted_qty?: number;
}

export interface W2WCountProps {
    navigation?: NativeStackNavigationProp<RootStackParamList, 'W2W'>;
}

const W2W_STOCKROOM_KEY = 'w2w_stockroom';
const W2W_STOCKROOMS_LIST_KEY = 'w2w_available_stockrooms';
const W2W_ASSIGNED_ZONES_KEY = 'w2w_assigned_zones_cache';
const W2W_ALLOWED_BINS_KEY = 'w2w_allowed_bins_cache';
const W2W_VALID_BINS_KEY = 'w2w_valid_bins_cache';
const MASTER_CHUNK_SIZE = 1000;
const getMasterCacheKey = (stk: string) => `w2w_items_master_${stk}`;
const getMasterChunksCountKey = (stk: string) => `w2w_items_master_${stk}_chunks`;
const getMasterChunkKey = (stk: string, idx: number) =>
    `w2w_items_master_${stk}_chunk_${idx}`;
const getMasterExtraKey = (stk: string) => `w2w_items_master_${stk}_extra`;
const getStateCacheKey = (stk: string) => `w2w_session_stage_${stk}`;
const getCountedMapKey = (stk: string) => `w2w_counted_map_${stk}`;
const getRecentCountsKey = (stk: string) => `w2w_recent_counts_${stk}`;
const buildCountKey = (loc: string, code: string) =>
    `${loc.trim().toUpperCase()}::${code.trim().toUpperCase()}`;
const getRecountListKey = (stk: string) => `w2w_recount_list_${stk}`;
const getRecountLocalMarksKey = (stk: string) => `w2w_recount_marks_${stk}`;

// Identifica un ítem de la lista de reconteo por (BIN sistema + SKU),
// ya que un mismo SKU puede aparecer en más de un BIN.
const buildRecountItemKey = (binLocation: string | undefined, code: string) =>
    buildCountKey(
        binLocation && binLocation.trim() ? binLocation : 'N/A',
        code
    );

interface CachedRecountList {
    stage: number;
    items: W2WItemData[];
}

// Reconteos registrados en el dispositivo que el servidor aún no refleja
// (encolados offline o guardados antes de refrescar la lista).
interface LocalRecountMark {
    qty: number;
    stage: number;
}

const sortRecountItems = (items: W2WItemData[]): W2WItemData[] =>
    [...items].sort((a, b) => {
        const recA = Boolean(a.is_recounted);
        const recB = Boolean(b.is_recounted);
        if (recA !== recB) return recA ? 1 : -1;
        const locA = (a.bin_location || '').trim().toUpperCase();
        const locB = (b.bin_location || '').trim().toUpperCase();
        const emptyA = !locA || locA === 'N/A';
        const emptyB = !locB || locB === 'N/A';
        if (emptyA !== emptyB) return emptyA ? 1 : -1;
        const cmp = locA.localeCompare(locB, undefined, {
            numeric: true,
            sensitivity: 'base',
        });
        if (cmp !== 0) return cmp;
        return (a.item_code || '').localeCompare(b.item_code || '');
    });

// Aplica las marcas locales sobre la lista del servidor. Las marcas que el
// servidor ya refleja (is_recounted) se descartan.
const applyLocalRecountMarks = (
    items: W2WItemData[],
    marks: Record<string, LocalRecountMark>,
    currentStage: number
): { items: W2WItemData[]; marks: Record<string, LocalRecountMark> } => {
    const remaining: Record<string, LocalRecountMark> = {};
    const merged = items.map((it) => {
        const key = buildRecountItemKey(it.bin_location, it.item_code);
        const mark = marks[key];
        if (!mark || mark.stage !== currentStage) return it;
        if (it.is_recounted) return it;
        remaining[key] = mark;
        return { ...it, is_recounted: true, counted_qty_in_stage: mark.qty };
    });
    return { items: merged, marks: remaining };
};

async function saveMasterCatalogChunked(
    stk: string,
    catalogMap: Record<string, W2WItemData>
): Promise<void> {
    const entries = Object.entries(catalogMap);
    const chunkCount = Math.ceil(entries.length / MASTER_CHUNK_SIZE);
    const pairs: [string, string][] = [
        [getMasterChunksCountKey(stk), String(chunkCount)],
    ];
    for (let i = 0; i < chunkCount; i++) {
        const sliceObj = Object.fromEntries(
            entries.slice(i * MASTER_CHUNK_SIZE, (i + 1) * MASTER_CHUNK_SIZE)
        );
        pairs.push([getMasterChunkKey(stk, i), JSON.stringify(sliceObj)]);
    }
    await AsyncStorage.multiSet(pairs);
    // Eliminar clave antigua monolítica para evitar CursorWindow en Android
    await AsyncStorage.removeItem(getMasterCacheKey(stk)).catch(() => {});
}

async function loadMasterCatalogChunked(
    stk: string
): Promise<Record<string, W2WItemData>> {
    const countStr = await AsyncStorage.getItem(getMasterChunksCountKey(stk));
    const merged: Record<string, W2WItemData> = {};

    if (countStr) {
        const count = parseInt(countStr, 10) || 0;
        if (count > 0) {
            const keys = Array.from({ length: count }, (_, i) =>
                getMasterChunkKey(stk, i)
            );
            const rows = await AsyncStorage.multiGet(keys);
            for (const [, val] of rows) {
                if (val) {
                    Object.assign(
                        merged,
                        JSON.parse(val) as Record<string, W2WItemData>
                    );
                }
            }
        }
    } else {
        try {
            const legacy = await AsyncStorage.getItem(getMasterCacheKey(stk));
            if (legacy) {
                Object.assign(
                    merged,
                    JSON.parse(legacy) as Record<string, W2WItemData>
                );
            }
        } catch {
            // Si la clave antigua excede 2MB (CursorWindow), eliminarla
            await AsyncStorage.removeItem(getMasterCacheKey(stk)).catch(
                () => {}
            );
        }
    }

    try {
        const extraStr = await AsyncStorage.getItem(getMasterExtraKey(stk));
        if (extraStr) {
            Object.assign(
                merged,
                JSON.parse(extraStr) as Record<string, W2WItemData>
            );
        }
    } catch {
        // Ignorar si extra falla
    }

    return merged;
}

export const W2WCount: React.FC<W2WCountProps> = ({ navigation }) => {
    const { isConnected } = useContext(SyncContext);
    const isConnectedRef = useRef(isConnected);
    isConnectedRef.current = isConnected;

    // Stockroom & Stage & Session Info
    const [stockroom, setStockroom] = useState<string>('01');
    const [availableStockrooms, setAvailableStockrooms] = useState<string[]>([
        '01',
    ]);
    const [stagesByStockroom, setStagesByStockroom] = useState<
        Record<string, number>
    >({});
    const [loadingStockrooms, setLoadingStockrooms] = useState(false);
    const [stockroomModalOpen, setStockroomModalOpen] = useState(false);
    const [hasConfirmedStockroom, setHasConfirmedStockroom] = useState(false);
    const [stage, setStage] = useState(1); // 1: Conteo Gral, 2: Reconteo, 3: Conciliación
    const [activeSession, setActiveSession] = useState<W2WSession | null>(null);
    const [activeSessionId, setActiveSessionId] = useState<number | null>(null);
    const [loadingSummary, setLoadingSummary] = useState(false);
    const [loadingSession, setLoadingSession] = useState(false);

    // Local Master Cache (in-memory mirror of AsyncStorage for instant lookup)
    const [masterCatalog, setMasterCatalog] = useState<
        Record<string, W2WItemData>
    >({});
    const [syncingMaster, setSyncingMaster] = useState(false);

    // Form Capture State
    const [countedLocation, setCountedLocation] = useState('');
    const [locationModalOpen, setLocationModalOpen] = useState(false);
    const [checkingLocation, setCheckingLocation] = useState(false);
    const [closingLocation, setClosingLocation] = useState(false);
    const [closedLocationsLocal, setClosedLocationsLocal] = useState<
        Record<string, { closedBy: string; closedAt: string }>
    >({});

    // Bloquear botón atrás de Android mientras se está dentro de una ubicación abierta
    useEffect(() => {
        if (!locationModalOpen) return;
        const sub = BackHandler.addEventListener('hardwareBackPress', () => {
            Alert.alert(
                'Ubicación abierta',
                `Debe cerrar la ubicación "${countedLocation}" antes de salir.`
            );
            return true;
        });
        return () => sub.remove();
    }, [locationModalOpen, countedLocation]);
    const [itemCode, setItemCode] = useState('');
    const [description, setDescription] = useState('');
    const [binSys, setBinSys] = useState('');
    const [countedQty, setCountedQty] = useState('');
    const [itemData, setItemData] = useState<W2WItemData | null>(null);
    const [loadingItem, setLoadingItem] = useState(false);
    const [isSaving, setIsSaving] = useState(false);
    const [recentCounts, setRecentCounts] = useState<RecentW2WCount[]>([]);
    const [countedItemsMap, setCountedItemsMap] = useState<
        Record<string, CountedItemRecord>
    >({});
    const countedItemsMapRef = useRef<Record<string, CountedItemRecord>>({});
    countedItemsMapRef.current = countedItemsMap;

    // Duplicate (BIN + SKU) Detection & Correction Modals
    const [duplicatePrompt, setDuplicatePrompt] =
        useState<DuplicateCountPrompt | null>(null);
    const [correctionModalData, setCorrectionModalData] =
        useState<DuplicateCountPrompt | null>(null);
    const [correctionMode, setCorrectionMode] = useState<'overwrite' | 'add'>(
        'overwrite'
    );
    const [correctionQty, setCorrectionQty] = useState('');

    // Stage >= 2 Recounts List
    const [recountItems, setRecountItems] = useState<W2WItemData[]>([]);
    const [loadingRecounts, setLoadingRecounts] = useState(false);
    const [recountFilterTab, setRecountFilterTab] = useState<'pending' | 'all'>(
        'pending'
    );
    const [recountSearch, setRecountSearch] = useState('');
    const [recountModalItem, setRecountModalItem] =
        useState<W2WItemData | null>(null);
    const [recountModalLoc, setRecountModalLoc] = useState('');
    const [recountModalQty, setRecountModalQty] = useState('');
    const recountMarksRef = useRef<Record<string, LocalRecountMark>>({});
    const recountRequestIdRef = useRef(0);
    const assignedZonesRef = useRef<string[]>([]);
    const allowedBinsByStockroomRef = useRef<Record<string, Set<string>>>({});
    const validBinsByStockroomRef = useRef<Record<string, Set<string>>>({});
    const allValidBinsRef = useRef<Set<string>>(new Set());
    // true cuando la etapa actual proviene de caché o servidor para la bodega
    // seleccionada (no del valor por defecto). Evita falsos "cambio de fase".
    const stageKnownRef = useRef(false);

    // Hardware & Camera Scanner
    const [scannerOpen, setScannerOpen] = useState(false);
    const [scanTarget, setScanTarget] = useState<'location' | 'item' | null>(
        null
    );

    // Refs
    const locationInputRef = useRef<TextInput | null>(null);
    const itemInputRef = useRef<TextInput | null>(null);
    const qtyInputRef = useRef<TextInput | null>(null);
    const stageRef = useRef(stage);
    const activeSessionRef = useRef(activeSession);
    const activeSessionIdRef = useRef(activeSessionId);
    const phaseAlertShownRef = useRef(false);
    const stockroomRef = useRef(stockroom);

    stockroomRef.current = stockroom;
    stageRef.current = stage;
    activeSessionRef.current = activeSession;
    activeSessionIdRef.current = activeSessionId;

    // Persist local session/stage snapshot
    const persistLocalState = useCallback(
        async (
            stk: string,
            nextStage: number,
            nextSession: W2WSession | null,
            nextSessionId: number | null
        ) => {
            try {
                const snapshot: CachedW2WState = {
                    stage: nextStage,
                    activeSession: nextSession,
                    activeSessionId: nextSessionId,
                };
                await AsyncStorage.setItem(
                    getStateCacheKey(stk),
                    JSON.stringify(snapshot)
                );
            } catch (e) {
                console.warn('[W2W Cache] Error guardando estado local:', e);
            }
        },
        []
    );

    // Persist local counted items map & recent counts
    const recordLocalCount = useCallback(
        (
            stk: string,
            record: CountedItemRecord,
            offline: boolean
        ) => {
            const key = buildCountKey(
                record.counted_location,
                record.item_code
            );
            const nextMap = {
                ...countedItemsMapRef.current,
                [key]: record,
            };
            countedItemsMapRef.current = nextMap;
            setCountedItemsMap(nextMap);
            AsyncStorage.setItem(
                getCountedMapKey(stk),
                JSON.stringify(nextMap)
            ).catch(() => {});

            const timeLabel = new Date().toLocaleTimeString([], {
                hour: '2-digit',
                minute: '2-digit',
            });
            setRecentCounts((prev) => {
                const filtered = prev.filter(
                    (c) =>
                        !(
                            c.item_code.trim().toUpperCase() ===
                                record.item_code &&
                            c.counted_location.trim().toUpperCase() ===
                                record.counted_location
                        )
                );
                const nextRecent: RecentW2WCount[] = [
                    {
                        id: Date.now(),
                        item_code: record.item_code,
                        counted_location: record.counted_location,
                        counted_qty: record.counted_qty,
                        description: record.description || 'N/A',
                        time: timeLabel,
                        offline,
                    },
                    ...filtered.slice(0, 9),
                ];
                AsyncStorage.setItem(
                    getRecentCountsKey(stk),
                    JSON.stringify(nextRecent)
                ).catch(() => {});
                return nextRecent;
            });
        },
        []
    );

    const findPreviousCount = useCallback(
        (loc: string, code: string): CountedItemRecord | null => {
            const key = buildCountKey(loc, code);
            const existing = countedItemsMapRef.current[key];
            if (!existing) return null;
            if (
                stageRef.current > 0 &&
                existing.stage &&
                existing.stage !== stageRef.current
            ) {
                return null;
            }
            return existing;
        },
        []
    );

    // Load cached master & state for current stockroom
    const loadLocalCacheForStockroom = useCallback(async (stk: string) => {
        try {
            const [catalog, stateStr, countedMapStr, recentStr] =
                await Promise.all([
                    loadMasterCatalogChunked(stk),
                    AsyncStorage.getItem(getStateCacheKey(stk)),
                    AsyncStorage.getItem(getCountedMapKey(stk)),
                    AsyncStorage.getItem(getRecentCountsKey(stk)),
                ]);

            setMasterCatalog(catalog);

            let restoredStage = stageRef.current;
            if (stateStr) {
                const parsedState = JSON.parse(stateStr) as CachedW2WState;
                if (typeof parsedState.stage === 'number') {
                    restoredStage = parsedState.stage;
                    stageRef.current = parsedState.stage;
                    stageKnownRef.current = true;
                    setStage(parsedState.stage);
                }
                if (parsedState.activeSession) {
                    activeSessionRef.current = parsedState.activeSession;
                    activeSessionIdRef.current = parsedState.activeSessionId;
                    setActiveSession(parsedState.activeSession);
                    setActiveSessionId(parsedState.activeSessionId);
                }
            }

            const restoredMap: Record<string, CountedItemRecord> = {};
            if (countedMapStr) {
                const parsedMap = JSON.parse(countedMapStr) as Record<
                    string,
                    CountedItemRecord
                >;
                for (const [k, v] of Object.entries(parsedMap)) {
                    if (
                        restoredStage === 0 ||
                        !v.stage ||
                        v.stage === restoredStage
                    ) {
                        restoredMap[k] = v;
                    }
                }
            }

            if (recentStr) {
                const parsedRecent = JSON.parse(recentStr) as RecentW2WCount[];
                const pendingKeys = await getPendingW2WKeys(stk);
                const reconciled = parsedRecent.map((item) => {
                    const key = buildCountKey(
                        item.counted_location,
                        item.item_code
                    );
                    if (!restoredMap[key]) {
                        restoredMap[key] = {
                            item_code: item.item_code.trim().toUpperCase(),
                            counted_location: item.counted_location
                                .trim()
                                .toUpperCase(),
                            counted_qty: item.counted_qty,
                            description: item.description || 'N/A',
                            bin_location_system: 'N/A',
                            timestamp: new Date().toISOString(),
                            session_id: activeSessionIdRef.current,
                            stage: restoredStage,
                        };
                    }
                    if (!item.offline) return item;
                    return pendingKeys.has(key)
                        ? item
                        : { ...item, offline: false };
                });
                setRecentCounts(reconciled);
            } else {
                setRecentCounts([]);
            }

            countedItemsMapRef.current = restoredMap;
            setCountedItemsMap(restoredMap);
        } catch (e) {
            console.warn('[W2W Cache] Error leyendo caché local:', e);
        }
    }, []);

    // Download full master catalog for offline lookup
    const syncMasterCatalog = useCallback(async (stk: string) => {
        if (!isConnectedRef.current) {
            console.log(
                '[W2W Cache] Sin red: conservando catálogo local guardado.'
            );
            return;
        }
        setSyncingMaster(true);
        try {
            // Endpoint recomendado en FastAPI: devuelve array o diccionario de ítems de la bodega
            const res = await client.get<
                W2WItemData[] | { items?: W2WItemData[] }
            >('/api/w2w/items_master', {
                params: { stockroom: stk },
                timeout: 25000,
            });

            const rawList = Array.isArray(res.data)
                ? res.data
                : res.data?.items || [];

            if (rawList.length > 0) {
                const catalogMap: Record<string, W2WItemData> = {};
                for (const item of rawList) {
                    if (item.item_code) {
                        const key = item.item_code.trim().toUpperCase();
                        catalogMap[key] = {
                            item_code: key,
                            description: item.description,
                            bin_location: item.bin_location,
                            stock_unit: item.stock_unit,
                            system_qty: item.system_qty,
                            in_master: true,
                        };
                    }
                }
                setMasterCatalog(catalogMap);
                await saveMasterCatalogChunked(stk, catalogMap);
                console.log(
                    `[W2W Cache] Maestro sincronizado (${Object.keys(catalogMap).length} ítems)`
                );
            }
        } catch {
            // Si no hay red o el endpoint aún no existe, conserva la caché existente sin mostrar error
            console.log(
                '[W2W Cache] Usando catálogo local previamente guardado.'
            );
        } finally {
            setSyncingMaster(false);
        }
    }, []);

    // Upsert single item into local master cache
    const cacheSingleMasterItem = useCallback(
        async (stk: string, item: W2WItemData) => {
            if (!item.item_code || item.in_master === false) return;
            const key = item.item_code.trim().toUpperCase();
            const entry: W2WItemData = {
                item_code: key,
                description: item.description,
                bin_location: item.bin_location,
                stock_unit: item.stock_unit,
                system_qty: item.system_qty,
                in_master: true,
            };
            setMasterCatalog((prev) => ({ ...prev, [key]: entry }));
            try {
                const extraStr = await AsyncStorage.getItem(
                    getMasterExtraKey(stk)
                );
                const extraMap: Record<string, W2WItemData> = extraStr
                    ? (JSON.parse(extraStr) as Record<string, W2WItemData>)
                    : {};
                extraMap[key] = entry;
                await AsyncStorage.setItem(
                    getMasterExtraKey(stk),
                    JSON.stringify(extraMap)
                );
            } catch {
                // Ignorar error de escritura en caché extra
            }
        },
        []
    );

    // Fetch available stockrooms & stages
    const fetchStockrooms = useCallback(async () => {
        const applyValidBinsMap = (
            rawByStk: Record<string, string[]>,
            persist = false
        ) => {
            const nextMap: Record<string, Set<string>> = {};
            const allSet = new Set<string>();
            Object.entries(rawByStk).forEach(([stk, bins]) => {
                if (Array.isArray(bins)) {
                    const stkKey = String(stk).trim().toUpperCase() || '01';
                    const binSet = new Set<string>();
                    bins.forEach((b) => {
                        const clean = String(b).trim().toUpperCase();
                        if (clean) {
                            binSet.add(clean);
                            allSet.add(clean);
                        }
                    });
                    if (binSet.size > 0) {
                        nextMap[stkKey] = binSet;
                    }
                }
            });
            if (allSet.size > 0) {
                validBinsByStockroomRef.current = nextMap;
                allValidBinsRef.current = allSet;
                if (persist) {
                    AsyncStorage.setItem(
                        W2W_VALID_BINS_KEY,
                        JSON.stringify(rawByStk)
                    ).catch(() => {});
                }
            }
        };

        const restoreOfflineZones = async () => {
            try {
                const [
                    cachedZonesStr,
                    cachedBinsStr,
                    cachedValidBinsStr,
                    userStr,
                ] = await Promise.all([
                    AsyncStorage.getItem(W2W_ASSIGNED_ZONES_KEY),
                    AsyncStorage.getItem(W2W_ALLOWED_BINS_KEY),
                    AsyncStorage.getItem(W2W_VALID_BINS_KEY),
                    AsyncStorage.getItem('user'),
                ]);
                if (cachedZonesStr) {
                    const parsed = JSON.parse(cachedZonesStr) as string[];
                    if (Array.isArray(parsed)) {
                        assignedZonesRef.current = parsed
                            .map((z) => String(z).trim().toUpperCase())
                            .filter(Boolean);
                    }
                } else if (userStr) {
                    const userObj = JSON.parse(userStr) as {
                        assigned_zones?: string;
                    };
                    if (userObj?.assigned_zones) {
                        assignedZonesRef.current = userObj.assigned_zones
                            .split(',')
                            .map((z) => z.trim().toUpperCase())
                            .filter(Boolean);
                    }
                }
                if (cachedBinsStr) {
                    const parsedBins = JSON.parse(cachedBinsStr) as Record<
                        string,
                        string[]
                    >;
                    const nextMap: Record<string, Set<string>> = {};
                    Object.entries(parsedBins).forEach(([stk, bins]) => {
                        if (Array.isArray(bins)) {
                            nextMap[stk.toUpperCase()] = new Set(
                                bins.map((b) => String(b).trim().toUpperCase())
                            );
                        }
                    });
                    allowedBinsByStockroomRef.current = nextMap;
                }
                if (cachedValidBinsStr) {
                    const parsedValid = JSON.parse(
                        cachedValidBinsStr
                    ) as Record<string, string[]>;
                    if (parsedValid && typeof parsedValid === 'object') {
                        applyValidBinsMap(parsedValid, false);
                    }
                }
            } catch {
                // Ignorar error de lectura de caché de zonas
            }
        };

        if (!isConnectedRef.current) {
            const cachedList = await AsyncStorage.getItem(
                W2W_STOCKROOMS_LIST_KEY
            ).catch(() => null);
            if (cachedList) {
                setAvailableStockrooms(JSON.parse(cachedList) as string[]);
            }
            await restoreOfflineZones();
            return;
        }
        // Precargar maestro cacheado si aún no está en memoria
        if (allValidBinsRef.current.size === 0) {
            await restoreOfflineZones();
        }
        setLoadingStockrooms(true);
        try {
            const res = await client.get<W2WStockroomsResponse>(
                '/api/w2w/stockrooms'
            );
            const data = res.data;
            if (!data) return;

            if (
                Array.isArray(data.stockrooms) &&
                data.stockrooms.length > 0
            ) {
                const list = data.stockrooms;
                setAvailableStockrooms(list);
                setStockroom((prev) => (list.includes(prev) ? prev : list[0]));
                AsyncStorage.setItem(
                    W2W_STOCKROOMS_LIST_KEY,
                    JSON.stringify(list)
                ).catch(() => {});
            }
            if (Array.isArray(data.assigned_zones)) {
                const zonesClean = data.assigned_zones
                    .map((z) => String(z).trim().toUpperCase())
                    .filter(Boolean);
                assignedZonesRef.current = zonesClean;
                AsyncStorage.setItem(
                    W2W_ASSIGNED_ZONES_KEY,
                    JSON.stringify(zonesClean)
                ).catch(() => {});
            }
            if (
                data.allowed_bins_by_stockroom &&
                typeof data.allowed_bins_by_stockroom === 'object'
            ) {
                const nextMap: Record<string, Set<string>> = {};
                Object.entries(data.allowed_bins_by_stockroom).forEach(
                    ([stk, bins]) => {
                        if (Array.isArray(bins)) {
                            nextMap[stk.toUpperCase()] = new Set(
                                bins.map((b) => String(b).trim().toUpperCase())
                            );
                        }
                    }
                );
                allowedBinsByStockroomRef.current = nextMap;
                AsyncStorage.setItem(
                    W2W_ALLOWED_BINS_KEY,
                    JSON.stringify(data.allowed_bins_by_stockroom)
                ).catch(() => {});
            }
            let validBinsLoaded = false;
            if (
                data.valid_bins_by_stockroom &&
                typeof data.valid_bins_by_stockroom === 'object' &&
                Object.keys(data.valid_bins_by_stockroom).length > 0
            ) {
                applyValidBinsMap(data.valid_bins_by_stockroom, true);
                validBinsLoaded = allValidBinsRef.current.size > 0;
            } else if (
                Array.isArray(data.valid_bins) &&
                data.valid_bins.length > 0
            ) {
                applyValidBinsMap({ '*': data.valid_bins }, true);
                validBinsLoaded = allValidBinsRef.current.size > 0;
            }
            if (!validBinsLoaded) {
                try {
                    const slottingRes = await client.get<{
                        storage?: Record<
                            string,
                            {
                                bin_code?: string;
                                stockroom?: string;
                                stockrooms?: string[];
                            }
                        >;
                    }>('/api/admin/slotting-config', { timeout: 6000 });
                    const storage = slottingRes.data?.storage;
                    if (storage && typeof storage === 'object') {
                        const extractedByStk: Record<string, string[]> = {};
                        Object.entries(storage).forEach(([rawKey, info]) => {
                            const binCode = String(
                                info?.bin_code || rawKey.split('::')[0] || ''
                            )
                                .trim()
                                .toUpperCase();
                            if (!binCode) return;
                            const stks =
                                Array.isArray(info?.stockrooms) &&
                                info.stockrooms.length > 0
                                    ? info.stockrooms
                                    : String(
                                          info?.stockroom ||
                                              (rawKey.includes('::')
                                                  ? rawKey.split('::')[1]
                                                  : '01')
                                      )
                                          .split(',')
                                          .map((s) => s.trim())
                                          .filter(Boolean);
                            const normalizedStks =
                                stks.length > 0 ? stks : ['01'];
                            normalizedStks.forEach((stk) => {
                                const stkKey =
                                    String(stk).trim().toUpperCase() || '01';
                                if (!extractedByStk[stkKey]) {
                                    extractedByStk[stkKey] = [];
                                }
                                extractedByStk[stkKey].push(binCode);
                            });
                        });
                        if (Object.keys(extractedByStk).length > 0) {
                            applyValidBinsMap(extractedByStk, true);
                        }
                    }
                } catch {
                    // Operadores sin permiso 'inventory' dependen de exists_in_master en /api/locations/status
                }
            }
            if (
                data.stages_by_stockroom &&
                typeof data.stages_by_stockroom === 'object'
            ) {
                setStagesByStockroom(data.stages_by_stockroom);
            }
        } catch (e) {
            console.warn('Error al obtener bodegas W2W (modo offline):', e);
            const cachedList = await AsyncStorage.getItem(
                W2W_STOCKROOMS_LIST_KEY
            ).catch(() => null);
            if (cachedList) {
                setAvailableStockrooms(JSON.parse(cachedList) as string[]);
            }
            await restoreOfflineZones();
        } finally {
            setLoadingStockrooms(false);
        }
    }, []);

    // Fetch Active Session for User & Stockroom
    const fetchActiveSession =
        useCallback(async (): Promise<W2WSession | null> => {
            if (!isConnectedRef.current) {
                console.log(
                    '[W2W Offline] Sin red; manteniendo sesión en caché.'
                );
                return activeSessionRef.current;
            }
            setLoadingSession(true);
            try {
                const res = await client.get<W2WSession>(
                    '/api/sessions/active',
                    { params: { stockroom } }
                );
                if (
                    !res.data ||
                    typeof res.data !== 'object' ||
                    Array.isArray(res.data)
                ) {
                    // Respuesta no válida (ej. portal cautivo HTML): mantener sesión local
                    return activeSessionRef.current;
                }
                if (res.data.id || res.data.session_id) {
                    const sId = res.data.id || res.data.session_id || null;
                    activeSessionRef.current = res.data;
                    activeSessionIdRef.current = sId;
                    setActiveSession(res.data);
                    setActiveSessionId(sId);
                    persistLocalState(stockroom, stageRef.current, res.data, sId);
                    return res.data;
                } else {
                    activeSessionRef.current = null;
                    activeSessionIdRef.current = null;
                    setActiveSession(null);
                    setActiveSessionId(null);
                    persistLocalState(stockroom, stageRef.current, null, null);
                    return null;
                }
            } catch (e) {
                // Ante cualquier fallo de red, timeout, 5xx o sesión HTTP vencida (401/403),
                // conservamos la sesión local en caché para no interrumpir el conteo offline.
                console.log(
                    '[W2W Offline] No se pudo validar sesión en servidor; manteniendo sesión en caché.',
                    isAxiosError(e) ? e.response?.status || e.message : e
                );
                return activeSessionRef.current;
            } finally {
                setLoadingSession(false);
            }
        }, [stockroom, persistLocalState]);

    // Única rutina para aplicar un cambio de fase o cierre de sesión remoto:
    // limpia la sesión y el estado de captura, y avisa al operador.
    const handleRemotePhaseChange = useCallback(
        (nextStage: number, stageChanged: boolean) => {
            const stk = stockroomRef.current;
            phaseAlertShownRef.current = true;
            stageRef.current = nextStage;
            stageKnownRef.current = true;
            activeSessionRef.current = null;
            activeSessionIdRef.current = null;
            recountMarksRef.current = {};
            setScannerOpen(false);
            setLocationModalOpen(false);
            setClosedLocationsLocal({});
            setRecountModalItem(null);
            setRecountSearch('');
            setRecountItems([]);
            setStage(nextStage);
            setActiveSession(null);
            setActiveSessionId(null);
            setItemCode('');
            setDescription('');
            setBinSys('');
            setItemData(null);
            setCountedQty('');
            // Si el inventario finalizó (Fase 0), regresar a selección de bodega;
            // si avanzó a otra fase (>= 1), quedarse en la bodega en la pantalla de Iniciar Sesión de la nueva fase.
            if (nextStage === 0) {
                setHasConfirmedStockroom(false);
            }
            persistLocalState(stk, nextStage, null, null);
            fetchStockrooms();
            Vibration.vibrate([0, 150, 80, 150]);

            const message =
                nextStage === 0
                    ? `La fase de inventario en la Bodega ${stk} ha finalizado en el servidor.`
                    : stageChanged
                      ? `La Bodega ${stk} cambió a Fase ${nextStage}. Inicia sesión para continuar en la nueva fase.`
                      : `La sesión de conteo en la Bodega ${stk} fue cerrada en el servidor.`;

            Alert.alert('Fase Finalizada', message, [
                {
                    text: 'Aceptar',
                    onPress: () => {
                        phaseAlertShownRef.current = false;
                    },
                },
            ]);
        },
        [persistLocalState, fetchStockrooms]
    );

    // Fetch Stage Info
    const fetchSummary = useCallback(async () => {
        if (!isConnectedRef.current) {
            return;
        }
        setLoadingSummary(true);
        try {
            const res = await client.get<{
                stage?: number | null;
                stages_by_stockroom?: Record<string, number>;
            }>('/api/admin/inventory/summary', { params: { stockroom } });
            if (
                res.data &&
                typeof res.data === 'object' &&
                !Array.isArray(res.data)
            ) {
                if (stockroom !== stockroomRef.current) {
                    // Respuesta de una bodega que ya no está seleccionada
                    return;
                }
                const nextStage =
                    res.data.stage !== undefined && res.data.stage !== null
                        ? Number(res.data.stage)
                        : 0;
                if (
                    res.data.stages_by_stockroom &&
                    typeof res.data.stages_by_stockroom === 'object'
                ) {
                    setStagesByStockroom(res.data.stages_by_stockroom);
                }
                const prevStage = stageRef.current;
                if (
                    stageKnownRef.current &&
                    prevStage > 0 &&
                    nextStage !== prevStage
                ) {
                    // Cambio de fase detectado (SSE, sync o polling): siempre
                    // pasar por la rutina que limpia la sesión y avisa.
                    if (!phaseAlertShownRef.current) {
                        handleRemotePhaseChange(nextStage, true);
                    }
                    return;
                }
                stageRef.current = nextStage;
                stageKnownRef.current = true;
                setStage(nextStage);
                persistLocalState(
                    stockroom,
                    nextStage,
                    activeSessionRef.current,
                    activeSessionIdRef.current
                );
            }
        } catch (e) {
            if (isAxiosError(e) && !e.response) {
                console.log(
                    '[W2W Offline] Sin red al verificar etapa; usando etapa local.'
                );
            } else {
                console.error('Error al obtener estado de inventario W2W:', e);
            }
        } finally {
            setLoadingSummary(false);
        }
    }, [stockroom, persistLocalState, handleRemotePhaseChange]);

    // Persiste la lista de reconteo (ya con marcas locales) para uso offline
    const persistRecountList = useCallback(
        (stk: string, stg: number, items: W2WItemData[]) => {
            const snapshot: CachedRecountList = { stage: stg, items };
            AsyncStorage.setItem(
                getRecountListKey(stk),
                JSON.stringify(snapshot)
            ).catch(() => {});
        },
        []
    );

    const persistRecountMarks = useCallback(
        (stk: string, marks: Record<string, LocalRecountMark>) => {
            recountMarksRef.current = marks;
            AsyncStorage.setItem(
                getRecountLocalMarksKey(stk),
                JSON.stringify(marks)
            ).catch(() => {});
        },
        []
    );

    // Carga la lista de reconteo y las marcas locales desde caché (solo si
    // corresponden a la etapa actual).
    const loadCachedRecounts = useCallback(
        async (stk: string, stg: number) => {
            try {
                const [listStr, marksStr] = await Promise.all([
                    AsyncStorage.getItem(getRecountListKey(stk)),
                    AsyncStorage.getItem(getRecountLocalMarksKey(stk)),
                ]);
                const marks: Record<string, LocalRecountMark> = {};
                if (marksStr) {
                    const parsed = JSON.parse(marksStr) as Record<
                        string,
                        LocalRecountMark
                    >;
                    for (const [k, v] of Object.entries(parsed)) {
                        if (v && v.stage === stg) marks[k] = v;
                    }
                }
                recountMarksRef.current = marks;

                if (!listStr) return false;
                const cached = JSON.parse(listStr) as CachedRecountList;
                if (cached.stage !== stg || !Array.isArray(cached.items)) {
                    return false;
                }
                const merged = applyLocalRecountMarks(cached.items, marks, stg);
                setRecountItems(sortRecountItems(merged.items));
                return true;
            } catch (e) {
                console.warn('[W2W Cache] Error leyendo reconteos locales:', e);
                return false;
            }
        },
        []
    );

    // Marca un ítem como recontado en la lista local y en caché
    const markItemRecounted = useCallback(
        (binLocation: string | undefined, code: string, qty: number) => {
            const stk = stockroomRef.current;
            const stg = stageRef.current;
            const key = buildRecountItemKey(binLocation, code);
            persistRecountMarks(stk, {
                ...recountMarksRef.current,
                [key]: { qty, stage: stg },
            });
            setRecountItems((prev) => {
                const next = sortRecountItems(
                    prev.map((it) =>
                        buildRecountItemKey(it.bin_location, it.item_code) ===
                        key
                            ? {
                                  ...it,
                                  is_recounted: true,
                                  counted_qty_in_stage: qty,
                              }
                            : it
                    )
                );
                persistRecountList(stk, stg, next);
                return next;
            });
        },
        [persistRecountList, persistRecountMarks]
    );

    // Fetch Stage >= 2 Recount List (filtered by assigned aisles on backend, sorted by bin location)
    const fetchRecounts = useCallback(async (silent = false) => {
        const stk = stockroom;
        const requestId = ++recountRequestIdRef.current;
        if (!silent) {
            setLoadingRecounts(true);
        }
        try {
            if (!isConnectedRef.current) {
                if (!silent) {
                    await loadCachedRecounts(stk, stageRef.current);
                }
                return;
            }
            const res = await client.get<{ items?: W2WItemData[] }>(
                '/api/recount_list/active',
                { params: { stockroom: stk } }
            );
            // Ignorar respuestas obsoletas (cambio de bodega o petición más nueva)
            if (
                requestId !== recountRequestIdRef.current ||
                stk !== stockroomRef.current
            ) {
                return;
            }
            if (
                !res.data ||
                typeof res.data !== 'object' ||
                Array.isArray(res.data)
            ) {
                // Respuesta inválida (ej. portal cautivo): usar caché
                if (!silent) {
                    await loadCachedRecounts(stk, stageRef.current);
                }
                return;
            }
            const stg = stageRef.current;
            const merged = applyLocalRecountMarks(
                res.data.items || [],
                recountMarksRef.current,
                stg
            );
            const sorted = sortRecountItems(merged.items);
            persistRecountMarks(stk, merged.marks);
            persistRecountList(stk, stg, sorted);
            setRecountItems(sorted);
        } catch (e) {
            console.warn('Error al cargar lista de reconteos:', e);
            if (!silent && requestId === recountRequestIdRef.current) {
                await loadCachedRecounts(stk, stageRef.current);
            }
        } finally {
            if (requestId === recountRequestIdRef.current) {
                setLoadingRecounts(false);
            }
        }
    }, [stockroom, loadCachedRecounts, persistRecountList, persistRecountMarks]);

    // Start New Count Session
    const handleStartSession = async (): Promise<W2WSession | null> => {
        setLoadingSession(true);
        try {
            const res = await client.post<W2WSession>(
                '/api/sessions/start',
                null,
                { params: { stockroom } }
            );
            if (res.data && (res.data.id || res.data.session_id)) {
                const sId = res.data.id || res.data.session_id || null;
                setActiveSession(res.data);
                setActiveSessionId(sId);
                persistLocalState(stockroom, stage, res.data, sId);
                Vibration.vibrate(70);
                Alert.alert(
                    'Éxito',
                    `Sesión #${sId} de inventario iniciada en Bodega ${stockroom}.`
                );
                fetchSummary();
                return res.data;
            }
            return null;
        } catch (e) {
            console.error('Error al iniciar sesión:', e);
            const msg =
                isAxiosError(e) && !e.response
                    ? 'Sin conexión a internet. Debes iniciar sesión con red antes de entrar a zonas sin cobertura.'
                    : isAxiosError(e)
                      ? (e.response?.data as { detail?: string } | undefined)
                            ?.detail ||
                        'No se pudo iniciar la sesión de inventario.'
                      : 'No se pudo iniciar la sesión de inventario.';
            Alert.alert('Error', msg);
            return null;
        } finally {
            setLoadingSession(false);
        }
    };

    // Close Count Session
    const handleCloseSession = () => {
        const sId =
            activeSessionId || activeSession?.id || activeSession?.session_id;
        if (!sId) return;

        Alert.alert(
            'Cerrar Sesión',
            `¿Estás seguro de que deseas cerrar la sesión #${sId}?`,
            [
                { text: 'Cancelar', style: 'cancel' },
                {
                    text: 'Cerrar Sesión',
                    style: 'destructive',
                    onPress: async () => {
                        setLoadingSession(true);
                        try {
                            const res = await client.post<{ message?: string }>(
                                `/api/sessions/${sId}/close`
                            );
                            setActiveSession(null);
                            setActiveSessionId(null);
                            persistLocalState(stockroom, stage, null, null);
                            Vibration.vibrate(70);
                            Alert.alert(
                                'Éxito',
                                res.data?.message ||
                                    `Sesión #${sId} cerrada correctamente.`
                            );
                            fetchSummary();
                        } catch (e) {
                            console.error('Error al cerrar sesión:', e);
                            const msg = isAxiosError(e)
                                ? (
                                      e.response?.data as
                                          | { detail?: string }
                                          | undefined
                                  )?.detail ||
                                  'No se pudo cerrar la sesión de inventario.'
                                : 'No se pudo cerrar la sesión de inventario.';
                            Alert.alert('Error', msg);
                        } finally {
                            setLoadingSession(false);
                        }
                    },
                },
            ]
        );
    };

    const handleSelectStockroom = useCallback(
        (nextStockroom: string) => {
            setStockroomModalOpen(false);
            phaseAlertShownRef.current = false;
            setHasConfirmedStockroom(true);
            if (nextStockroom === stockroom) {
                return;
            }
            stageKnownRef.current = false;
            recountMarksRef.current = {};
            stockroomRef.current = nextStockroom;
            setStockroom(nextStockroom);
            setItemCode('');
            setDescription('');
            setBinSys('');
            setItemData(null);
            setCountedQty('');
            setRecountItems([]);
            setRecountSearch('');
            setRecountFilterTab('pending');
            setRecountModalItem(null);
            AsyncStorage.setItem(W2W_STOCKROOM_KEY, nextStockroom).catch(
                () => {}
            );
        },
        [stockroom]
    );

    useEffect(() => {
        let mounted = true;
        AsyncStorage.getItem(W2W_STOCKROOM_KEY)
            .then((saved) => {
                if (mounted && saved) {
                    setStockroom(saved);
                }
            })
            .catch(() => {})
            .finally(() => {
                if (mounted) {
                    fetchStockrooms();
                }
            });
        return () => {
            mounted = false;
        };
    }, [fetchStockrooms]);

    useEffect(() => {
        if (!hasConfirmedStockroom) return;
        loadLocalCacheForStockroom(stockroom).then(async () => {
            // Primero la etapa y luego la sesión: si la fase cambió mientras la
            // app estaba cerrada, la sesión local se limpia y la consulta de
            // sesión deja el estado que realmente tiene el servidor (evita la
            // carrera entre ambas peticiones).
            await fetchSummary();
            await fetchActiveSession();
            syncMasterCatalog(stockroom);
        });
    }, [
        hasConfirmedStockroom,
        stockroom,
        loadLocalCacheForStockroom,
        fetchSummary,
        fetchActiveSession,
        syncMasterCatalog,
    ]);

    useEffect(() => {
        if (hasConfirmedStockroom && stage >= 2) {
            fetchRecounts();
        }
    }, [hasConfirmedStockroom, stage, fetchRecounts]);

    // Notificaciones SSE en tiempo real para cambios de fase y mutaciones W2W
    useEffect(() => {
        if (!hasConfirmedStockroom) return;
        let recountRefreshTimer: ReturnType<typeof setTimeout> | null = null;

        const unsubStage = subscribeInventoryStageChanged(() => {
            fetchSummary();
        });

        const unsubW2W = subscribeW2WCountMutated((payload) => {
            if (stageRef.current < 2) return;
            const currentStk = (stockroomRef.current || '01')
                .trim()
                .toUpperCase();
            if (
                payload.stockroom &&
                payload.stockroom.trim().toUpperCase() !== currentStk
            ) {
                return;
            }
            if (payload.item_code) {
                const evtCode = payload.item_code.trim().toUpperCase();
                const evtLoc = (payload.counted_location || '')
                    .trim()
                    .toUpperCase();
                setRecountItems((prev) => {
                    const matchingCodeCount = prev.filter(
                        (it) =>
                            (it.item_code || '').trim().toUpperCase() ===
                            evtCode
                    ).length;
                    let changed = false;
                    const updated = prev.map((it) => {
                        const codeMatch =
                            (it.item_code || '').trim().toUpperCase() ===
                            evtCode;
                        if (!codeMatch) return it;
                        const locNorm = (it.bin_location || '')
                            .trim()
                            .toUpperCase();
                        const locMatch =
                            !evtLoc ||
                            locNorm === evtLoc ||
                            matchingCodeCount === 1;
                        if (!locMatch) return it;
                        changed = true;
                        return {
                            ...it,
                            is_recounted: true,
                            counted_qty_in_stage:
                                typeof payload.counted_qty === 'number'
                                    ? payload.counted_qty
                                    : it.counted_qty_in_stage,
                        };
                    });
                    if (!changed) return prev;
                    const sorted = sortRecountItems(updated);
                    persistRecountList(currentStk, stageRef.current, sorted);
                    return sorted;
                });
            }
            if (recountRefreshTimer) {
                clearTimeout(recountRefreshTimer);
            }
            recountRefreshTimer = setTimeout(() => {
                recountRefreshTimer = null;
                fetchRecounts(true);
            }, 300);
        });

        return () => {
            unsubStage();
            unsubW2W();
            if (recountRefreshTimer) {
                clearTimeout(recountRefreshTimer);
            }
        };
    }, [hasConfirmedStockroom, fetchSummary, fetchRecounts, persistRecountList]);

    // Monitorear si la fase o sesión fue cerrada/cambiada en el servidor
    const checkServerPhaseChange = useCallback(async () => {
        if (!hasConfirmedStockroom || stageRef.current <= 0) return;
        if (phaseAlertShownRef.current) return;
        if (!isConnectedRef.current) return;

        try {
            const [summaryRes, sessionRes] = await Promise.all([
                client.get<{ stage?: number | null }>(
                    '/api/admin/inventory/summary',
                    { params: { stockroom }, timeout: 5000 }
                ),
                client.get<W2WSession>('/api/sessions/active', {
                    params: { stockroom },
                    timeout: 5000,
                }),
            ]);

            if (
                !summaryRes.data ||
                typeof summaryRes.data !== 'object' ||
                Array.isArray(summaryRes.data) ||
                !sessionRes.data ||
                typeof sessionRes.data !== 'object' ||
                Array.isArray(sessionRes.data)
            ) {
                return;
            }

            const prevStage = stageRef.current;
            const nextStage =
                summaryRes.data?.stage !== undefined &&
                summaryRes.data?.stage !== null
                    ? Number(summaryRes.data.stage)
                    : 0;
            const hadSession = activeSessionRef.current !== null;
            const hasServerSession = Boolean(
                sessionRes.data &&
                    (sessionRes.data.id || sessionRes.data.session_id)
            );

            const stageChanged = prevStage > 0 && nextStage !== prevStage;
            const sessionClosedRemotely = hadSession && !hasServerSession;

            if (stockroom !== stockroomRef.current) return;
            if (stageChanged || sessionClosedRemotely) {
                handleRemotePhaseChange(nextStage, stageChanged);
            }
        } catch {
            // Si no hay red (modo offline), no interrumpir al usuario
        }
    }, [hasConfirmedStockroom, stockroom, handleRemotePhaseChange]);

    useEffect(() => {
        if (!hasConfirmedStockroom) return;

        const handleSyncCompleted = async () => {
            const pendingKeys = await getPendingW2WKeys(stockroom);
            setRecentCounts((prev) => {
                let changed = false;
                const next = prev.map((item) => {
                    if (!item.offline) return item;
                    const key = buildCountKey(
                        item.counted_location,
                        item.item_code
                    );
                    if (!pendingKeys.has(key)) {
                        changed = true;
                        return { ...item, offline: false };
                    }
                    return item;
                });
                if (changed) {
                    AsyncStorage.setItem(
                        getRecentCountsKey(stockroom),
                        JSON.stringify(next)
                    ).catch(() => {});
                }
                return changed ? next : prev;
            });
            fetchSummary();
            if (stageRef.current >= 2) {
                fetchRecounts();
            }
        };

        eventEmitter.on(EVENTS.SYNC_COMPLETED, handleSyncCompleted);
        return () => {
            eventEmitter.off(EVENTS.SYNC_COMPLETED, handleSyncCompleted);
        };
    }, [hasConfirmedStockroom, stockroom, fetchSummary, fetchRecounts]);

    useEffect(() => {
        if (!hasConfirmedStockroom || stage <= 0) return;

        const interval = setInterval(() => {
            checkServerPhaseChange();
            if (stageRef.current >= 2 && isConnectedRef.current) {
                fetchRecounts(true);
            }
        }, 10000);

        const appStateSub = AppState.addEventListener('change', (nextState) => {
            if (nextState === 'active') {
                checkServerPhaseChange();
                if (stageRef.current >= 2 && isConnectedRef.current) {
                    fetchRecounts(true);
                }
            }
        });

        return () => {
            clearInterval(interval);
            appStateSub.remove();
        };
    }, [hasConfirmedStockroom, stage, checkServerPhaseChange, fetchRecounts]);

    // Handle Item Search (Online first, fallback to local master cache)
    const handleSearchItem = async (
        codeToSearch?: string,
        options?: { skipFocusQty?: boolean }
    ) => {
        const rawCode = (codeToSearch || itemCode || '').trim();
        if (!rawCode) return;
        const parsed = parseBarcode(rawCode);
        const code = (parsed.itemCode || rawCode).trim().toUpperCase();
        if (!code) return;
        setItemCode(code);

        setLoadingItem(true);
        let shouldFocusQty = false;
        let resolvedCode = code;
        let resolvedDesc = 'N/A';
        let resolvedBinSys = 'N/A';

        try {
            if (!isConnectedRef.current) {
                throw new Error('OFFLINE_MODE');
            }
            const res = await client.get<W2WItemData>(
                `/api/get_item_for_counting/${encodeURIComponent(code)}`,
                { params: { stockroom }, timeout: 5000 }
            );
            if (res.data) {
                const isUncatalogued =
                    res.data.in_master === false && !res.data.in_wms_master;
                if (isUncatalogued) {
                    Vibration.vibrate([0, 150, 100, 150]);
                    Alert.alert(
                        'Ítem No Encontrado en Maestros',
                        `El código "${code}" no existe en el 250 ni en el Maestro WMS.\n\nVerifica que no sea un error de escaneo. ¿Deseas registrarlo como ítem no catalogado?`,
                        [
                            {
                                text: 'Cancelar / Re-escanear',
                                style: 'cancel',
                                onPress: () => {
                                    setItemCode('');
                                    setDescription('N/A');
                                    setBinSys('N/A');
                                    setItemData(null);
                                    setTimeout(
                                        () => itemInputRef.current?.focus(),
                                        80
                                    );
                                },
                            },
                            {
                                text: 'Confirmar Registro',
                                onPress: () => {
                                    const cCode = res.data.item_code || code;
                                    setItemCode(cCode);
                                    setDescription(
                                        res.data.description || 'N/A'
                                    );
                                    setBinSys(res.data.bin_location || 'N/A');
                                    setItemData(res.data);
                                    cacheSingleMasterItem(stockroom, res.data);
                                    setTimeout(
                                        () => qtyInputRef.current?.focus(),
                                        80
                                    );
                                },
                            },
                        ],
                        { cancelable: false }
                    );
                    return;
                }
                resolvedCode = res.data.item_code || code;
                resolvedDesc = res.data.description || 'N/A';
                resolvedBinSys = res.data.bin_location || 'N/A';
                setItemCode(resolvedCode);
                setDescription(resolvedDesc);
                setBinSys(resolvedBinSys);
                setItemData(res.data);
                cacheSingleMasterItem(stockroom, res.data);
                Vibration.vibrate(70);
                shouldFocusQty = true;
            }
        } catch (e) {
            // Buscar primero en el maestro cacheado localmente antes de declarar hallazgo
            const cachedItem = masterCatalog[code];
            if (cachedItem) {
                resolvedCode = cachedItem.item_code;
                resolvedDesc = cachedItem.description || 'N/A';
                resolvedBinSys = cachedItem.bin_location || 'N/A';
                setItemCode(resolvedCode);
                setDescription(resolvedDesc);
                setBinSys(resolvedBinSys);
                setItemData({ ...cachedItem, in_master: true });
                Vibration.vibrate(70);
                shouldFocusQty = true;
            } else {
                const isNetworkDrop =
                    !isConnectedRef.current || (isAxiosError(e) && !e.response);
                Vibration.vibrate([0, 150, 100, 150]);
                if (!isNetworkDrop) {
                    Alert.alert(
                        'Ítem No Encontrado en Maestros',
                        `El código "${code}" no existe en el 250 ni en el Maestro WMS.\n\nVerifica que no sea un error de escaneo. ¿Deseas registrarlo como ítem no catalogado?`,
                        [
                            {
                                text: 'Cancelar / Corregir',
                                style: 'cancel',
                                onPress: () => {
                                    setItemCode('');
                                    setDescription('N/A');
                                    setBinSys('N/A');
                                    setItemData(null);
                                    setTimeout(
                                        () => itemInputRef.current?.focus(),
                                        80
                                    );
                                },
                            },
                            {
                                text: 'Confirmar Registro',
                                onPress: () => {
                                    const desc =
                                        'HALLAZGO (SIN REGISTRO EN MAESTRO)';
                                    setItemData({
                                        item_code: code,
                                        description: desc,
                                        bin_location: 'N/A',
                                        system_qty: 0,
                                        in_master: false,
                                        in_wms_master: false,
                                    });
                                    setDescription(desc);
                                    setBinSys('N/A');
                                    setTimeout(
                                        () => qtyInputRef.current?.focus(),
                                        80
                                    );
                                },
                            },
                        ],
                        { cancelable: false }
                    );
                    return;
                }
                const fallbackDesc = 'SIN RED (VERIFICAR AL SINCRONIZAR)';
                resolvedDesc = fallbackDesc;
                resolvedBinSys = 'N/A';
                setItemData({
                    item_code: code,
                    description: fallbackDesc,
                    bin_location: 'N/A',
                    system_qty: 0,
                    in_master: false,
                });
                setDescription(fallbackDesc);
                setBinSys('N/A');
                shouldFocusQty = true;
            }
        } finally {
            setLoadingItem(false);
            const locClean = countedLocation.trim().toUpperCase();
            const existing = locClean
                ? findPreviousCount(locClean, resolvedCode)
                : null;
            if (existing) {
                shouldFocusQty = false;
                Vibration.vibrate([0, 80, 50, 80]);
                setDuplicatePrompt({
                    item_code: resolvedCode,
                    counted_location: locClean,
                    previous_qty: existing.counted_qty,
                    description: resolvedDesc,
                    bin_location_system: resolvedBinSys,
                });
            }
            if (shouldFocusQty && !options?.skipFocusQty) {
                setTimeout(() => {
                    qtyInputRef.current?.focus();
                }, 100);
            }
        }
    };

    // Handle Recount Search / Scan (Stage >= 2): auto-open modal on SKU or single-item BIN match
    const handleRecountSearchSubmit = (rawInput?: string) => {
        const raw = (rawInput ?? recountSearch).trim();
        if (!raw) return;
        const parsed = parseBarcode(raw);
        const parsedSku = (parsed.itemCode || raw).trim().toUpperCase();
        const parsedSkuNoZeros = parsedSku.replace(/^0+/, '');
        const rawClean = raw.toUpperCase();

        const matchesSku = (itemCodeVal?: string) => {
            const code = (itemCodeVal || '').trim().toUpperCase();
            if (!code) return false;
            return (
                code === parsedSku ||
                (parsedSkuNoZeros.length > 0 &&
                    code.replace(/^0+/, '') === parsedSkuNoZeros)
            );
        };

        const skuMatch =
            recountItems.find(
                (it) => !it.is_recounted && matchesSku(it.item_code)
            ) || recountItems.find((it) => matchesSku(it.item_code));

        if (skuMatch) {
            Vibration.vibrate(70);
            setRecountSearch('');
            openRecountModal(skuMatch);
            return;
        }

        const binPendingMatches = recountItems.filter(
            (it) =>
                !it.is_recounted &&
                (it.bin_location || '').trim().toUpperCase() === rawClean
        );
        if (binPendingMatches.length === 1) {
            Vibration.vibrate(70);
            setRecountSearch('');
            openRecountModal(binPendingMatches[0]);
            return;
        }

        const binAnyMatches =
            binPendingMatches.length > 0
                ? binPendingMatches
                : recountItems.filter(
                      (it) =>
                          (it.bin_location || '').trim().toUpperCase() ===
                          rawClean
                  );
        if (binAnyMatches.length > 0) {
            Vibration.vibrate(70);
            setRecountSearch(rawClean);
            return;
        }

        // Si hay un único ítem pendiente que coincide parcialmente, abrir su modal
        const partialPending = recountItems.filter(
            (it) =>
                !it.is_recounted &&
                ((it.item_code || '').toUpperCase().includes(parsedSku) ||
                    (it.bin_location || '').toUpperCase().includes(rawClean))
        );
        if (partialPending.length === 1) {
            Vibration.vibrate(70);
            setRecountSearch('');
            openRecountModal(partialPending[0]);
            return;
        }

        setRecountSearch(parsedSku);
    };

    // Enter Location (Step 1 -> Step 2 Modal) with server closed-location check
    const handleEnterLocation = async (rawLoc?: string) => {
        const locClean = (rawLoc ?? countedLocation).trim().toUpperCase();
        if (!locClean) {
            Alert.alert(
                'Ubicación requerida',
                'Escanee o ingrese el código de la ubicación (BIN).'
            );
            locationInputRef.current?.focus();
            return;
        }

        const blockIfNotInMaster = (customMessage?: string) => {
            if (allValidBinsRef.current.size === 0) return false;
            const stkKey = (stockroomRef.current || '01').toUpperCase();
            const stkBins = validBinsByStockroomRef.current[stkKey];
            const existsInMaster =
                (stkBins ? stkBins.has(locClean) : false) ||
                allValidBinsRef.current.has(locClean);
            if (!existsInMaster) {
                Vibration.vibrate([0, 120, 60, 120]);
                Alert.alert(
                    'Ubicación no válida',
                    customMessage ||
                        `La ubicación "${locClean}" no corresponde al maestro de ubicaciones del almacén.`
                );
                setCountedLocation('');
                locationInputRef.current?.focus();
                return true;
            }
            return false;
        };

        const blockIfLocallyClosed = () => {
            const localClosed = closedLocationsLocal[locClean];
            if (!localClosed) return false;
            Alert.alert(
                'Ubicación Cerrada',
                `La ubicación "${locClean}" ya fue cerrada en esta fase. No se puede volver a ingresar para evitar duplicados.`
            );
            setCountedLocation('');
            locationInputRef.current?.focus();
            return true;
        };

        const blockIfAisleNotAllowedOffline = () => {
            const allowedZones = assignedZonesRef.current;
            if (!allowedZones || allowedZones.length === 0) return false;
            const stkKey = (stockroomRef.current || '01').toUpperCase();
            const allowedBins = allowedBinsByStockroomRef.current[stkKey];
            const hasOfficialBinsMap = Boolean(
                allowedBins && allowedBins.size > 0
            );
            const isAllowed = hasOfficialBinsMap
                ? Boolean(allowedBins?.has(locClean))
                : allowedZones.some((z) => locClean.startsWith(z));
            if (!isAllowed) {
                Vibration.vibrate([0, 120, 60, 120]);
                Alert.alert(
                    'Ubicación no permitida',
                    `Bin "${locClean}" corresponde a pasillo no asignado (Pasillos autorizados: ${allowedZones.join(', ')}).`
                );
                setCountedLocation('');
                locationInputRef.current?.focus();
                return true;
            }
            return false;
        };

        if (isConnectedRef.current) {
            setCheckingLocation(true);
            try {
                const res = await client.get('/api/locations/status', {
                    params: {
                        stockroom: stockroomRef.current,
                        location_code: locClean,
                    },
                    timeout: 5000,
                });
                if (
                    res.data?.exists_in_master === false ||
                    res.data?.valid === false
                ) {
                    Vibration.vibrate([0, 120, 60, 120]);
                    Alert.alert(
                        'Ubicación no válida',
                        res.data.master_message ||
                            `La ubicación "${locClean}" no corresponde al maestro de ubicaciones del almacén.`
                    );
                    setCountedLocation('');
                    locationInputRef.current?.focus();
                    return;
                }
                if (
                    res.data?.exists_in_master === undefined &&
                    res.data?.valid === undefined
                ) {
                    if (blockIfNotInMaster()) return;
                }
                if (res.data?.aisle_allowed === false) {
                    Alert.alert(
                        'Ubicación no permitida',
                        res.data.aisle_message ||
                            `Bin "${locClean}" corresponde a pasillo no asignado`
                    );
                    setCountedLocation('');
                    locationInputRef.current?.focus();
                    return;
                }
                if (res.data?.closed) {
                    const who = res.data.closed_by || 'otro operador';
                    setClosedLocationsLocal((prev) => ({
                        ...prev,
                        [locClean]: {
                            closedBy: who,
                            closedAt: res.data.closed_at || '',
                        },
                    }));
                    Alert.alert(
                        'Ubicación Cerrada',
                        `La ubicación "${locClean}" ya fue cerrada por ${who} en la Fase ${
                            res.data.stage ?? stageRef.current
                        }.\n\nNo puede ser ingresada por otro operador para evitar duplicados.`
                    );
                    setCountedLocation('');
                    locationInputRef.current?.focus();
                    return;
                }
                // Si el servidor indica que la ubicación está abierta (p. ej. fue reabierta en web),
                // limpiar cualquier marca local previa de cierre.
                if (closedLocationsLocal[locClean]) {
                    setClosedLocationsLocal((prev) => {
                        const next = { ...prev };
                        delete next[locClean];
                        return next;
                    });
                }
            } catch (err) {
                console.warn(
                    '[W2W] Error verificando estado de ubicación (usando respaldo local):',
                    err
                );
                if (blockIfNotInMaster()) return;
                if (blockIfAisleNotAllowedOffline()) return;
                if (blockIfLocallyClosed()) return;
            } finally {
                setCheckingLocation(false);
            }
        } else {
            if (blockIfNotInMaster()) return;
            if (blockIfAisleNotAllowedOffline()) return;
            if (blockIfLocallyClosed()) return;
        }

        setCountedLocation(locClean);
        setItemCode('');
        setDescription('');
        setBinSys('');
        setItemData(null);
        setCountedQty('');
        setLocationModalOpen(true);
        Vibration.vibrate(70);
        setTimeout(() => itemInputRef.current?.focus(), 200);
    };

    // Execute Close Location in Backend
    const executeCloseLocation = async () => {
        const locClean = countedLocation.trim().toUpperCase();
        if (!locClean || !activeSessionId) return;

        setClosingLocation(true);
        try {
            if (isConnectedRef.current) {
                await client.post('/api/locations/close', {
                    session_id: activeSessionId,
                    location_code: locClean,
                });
            }
            setClosedLocationsLocal((prev) => ({
                ...prev,
                [locClean]: {
                    closedBy: 'usted',
                    closedAt: new Date().toISOString(),
                },
            }));
            setLocationModalOpen(false);
            setCountedLocation('');
            setItemCode('');
            setDescription('');
            setBinSys('');
            setItemData(null);
            setCountedQty('');
            Vibration.vibrate([0, 60, 40, 60]);
            Alert.alert(
                'Ubicación Cerrada',
                `La ubicación "${locClean}" ha sido cerrada correctamente. Ningún otro operador podrá ingresar a ella.`
            );
            setTimeout(() => locationInputRef.current?.focus(), 200);
        } catch (err: any) {
            const detail =
                err?.response?.data?.detail ||
                'No se pudo cerrar la ubicación. Verifique su conexión e intente nuevamente.';
            Alert.alert('Error al cerrar ubicación', String(detail));
        } finally {
            setClosingLocation(false);
        }
    };

    // Confirm Close Location Alert
    const handleConfirmCloseLocation = () => {
        const locClean = countedLocation.trim().toUpperCase();
        if (!locClean) return;
        Alert.alert(
            'Confirmar Cierre de Ubicación',
            `¿Está seguro que desea cerrar la ubicación "${locClean}"?\n\nUna vez cerrada, ningún otro operador podrá ingresar a ella para evitar duplicados.`,
            [
                { text: 'Cancelar', style: 'cancel' },
                {
                    text: 'Cerrar Ubicación',
                    style: 'destructive',
                    onPress: executeCloseLocation,
                },
            ]
        );
    };

    // Handle Hardware & Camera Scan Result
    const handleScanResult = (scannedCode: string) => {
        setScannerOpen(false);
        if (!hasConfirmedStockroom || stage === 0 || !activeSession) return;
        if (!scannedCode) return;

        if (stage >= 2) {
            if (recountModalItem) {
                setRecountModalLoc(scannedCode.trim().toUpperCase());
                Vibration.vibrate(70);
            } else {
                handleRecountSearchSubmit(scannedCode);
            }
            setScanTarget(null);
            return;
        }

        const parsed = parseBarcode(scannedCode);
        const clean = (parsed.itemCode || scannedCode).trim().toUpperCase();

        if (!locationModalOpen || scanTarget === 'location') {
            handleEnterLocation(scannedCode);
        } else {
            setItemCode(clean);
            handleSearchItem(clean);
        }
        setScanTarget(null);
    };

    // Zebra / Datalogic Hardware Scanner Listener
    useDataWedge((code) => handleScanResult(code));

    // Save W2W Physical Count (Supports instant offline queueing)
    const handleSaveCount = async () => {
        const locClean = countedLocation.trim().toUpperCase();
        const codeClean = itemCode.trim().toUpperCase();
        const qtyNum = parseInt(countedQty, 10);

        if (!locClean) {
            Alert.alert(
                'Validación',
                'Por favor ingrese la ubicación física contada.'
            );
            locationInputRef.current?.focus();
            return;
        }

        if (!codeClean) {
            Alert.alert(
                'Validación',
                'Por favor escanee o ingrese el SKU del producto.'
            );
            itemInputRef.current?.focus();
            return;
        }

        if (isNaN(qtyNum) || qtyNum < 0) {
            Alert.alert(
                'Validación',
                'Ingrese una cantidad entera válida (>= 0).'
            );
            qtyInputRef.current?.focus();
            return;
        }

        // Bloquear ítems que no existen ni en el maestro de ítems ni en el maestro WMS
        const isNotCataloged =
            itemData &&
            itemData.item_code.trim().toUpperCase() === codeClean &&
            itemData.in_master === false &&
            !itemData.in_wms_master;
        const hasLocalCatalog = Object.keys(masterCatalog).length > 0;
        const missingInLocalCatalog =
            !itemData && hasLocalCatalog && !masterCatalog[codeClean];

        if (isNotCataloged || missingInLocalCatalog) {
            Vibration.vibrate([0, 80, 50, 80]);
            Alert.alert(
                'Ítem no registrado',
                `El ítem "${codeClean}" no existe en el maestro de ítems ni en el maestro WMS. No se permite su registro.`
            );
            itemInputRef.current?.focus();
            return;
        }

        // Verificar si la llave (BIN + item_code) ya tiene un conteo previo
        const existingCount = findPreviousCount(locClean, codeClean);
        if (existingCount) {
            Vibration.vibrate([0, 80, 50, 80]);
            setDuplicatePrompt({
                item_code: codeClean,
                counted_location: locClean,
                previous_qty: existingCount.counted_qty,
                description:
                    description || existingCount.description || 'N/A',
                bin_location_system:
                    binSys || existingCount.bin_location_system || 'N/A',
                attempted_qty: qtyNum,
            });
            return;
        }

        // Verificar sesión activa antes de guardar (usa caché local si no hay red)
        let currentSessionId = activeSessionId || activeSessionIdRef.current;
        if (!currentSessionId) {
            const active = await fetchActiveSession();
            if (active && (active.id || active.session_id)) {
                currentSessionId = active.id || active.session_id || null;
            }
        }

        if (!currentSessionId) {
            Alert.alert(
                'Sin Sesión Activa',
                'No tienes una sesión de inventario activa. ¿Deseas iniciar una nueva sesión ahora?',
                [
                    { text: 'Cancelar', style: 'cancel' },
                    {
                        text: 'Iniciar Sesión',
                        onPress: () => handleStartSession(),
                    },
                ]
            );
            return;
        }

        setIsSaving(true);
        const nowIso = new Date().toISOString();
        const payload = {
            session_id: currentSessionId,
            stockroom: stockroom || '01',
            item_code: codeClean,
            counted_qty: qtyNum,
            counted_location: locClean,
            description: description || 'N/A',
            bin_location_system: binSys || 'N/A',
            timestamp: nowIso,
            // Fase en la que se capturó (los conteos offline pueden sincronizarse
            // después de un cambio de fase; el servidor debe validarla).
            stage: stageRef.current,
        };

        const countRecord: CountedItemRecord = {
            item_code: codeClean,
            counted_location: locClean,
            counted_qty: qtyNum,
            description: description || 'N/A',
            bin_location_system: binSys || 'N/A',
            timestamp: nowIso,
            session_id: currentSessionId,
            stage: stageRef.current,
        };

        const resetFormAfterSave = () => {
            setItemCode('');
            setDescription('');
            setBinSys('');
            setItemData(null);
            setCountedQty('');
            setTimeout(() => itemInputRef.current?.focus(), 150);
        };

        // Guardado instantáneo en cola offline cuando no hay red
        if (!isConnectedRef.current) {
            try {
                await queueRequest('/api/w2w/save_count', 'post', payload);
                eventEmitter.emit(EVENTS.SYNC_NEEDED);
                Vibration.vibrate([0, 80, 40, 80]);
                recordLocalCount(stockroom || '01', countRecord, true);
                resetFormAfterSave();
            } finally {
                setIsSaving(false);
            }
            return;
        }

        try {
            const res = await client.post('/api/w2w/save_count', payload);
            if (res.status === 200 || res.status === 201) {
                Vibration.vibrate([0, 100, 50, 100]);
                recordLocalCount(stockroom || '01', countRecord, false);
                resetFormAfterSave();
                fetchSummary();
                if (stage >= 2) fetchRecounts();
            }
        } catch (e) {
            if (isAxiosError(e) && e.response?.status === 409) {
                const errData = (e.response.data || {}) as {
                    existing_qty?: number;
                    existing_username?: string;
                    stage?: number;
                };
                Vibration.vibrate([0, 120, 60, 120]);
                setDuplicatePrompt({
                    item_code: codeClean,
                    counted_location: locClean,
                    previous_qty: Number(errData.existing_qty ?? 0),
                    description: description || 'N/A',
                    bin_location_system: binSys || 'N/A',
                    existing_username: errData.existing_username,
                    stage: errData.stage ?? stage,
                    attempted_qty: qtyNum,
                });
                return;
            }
            // Si no hubo respuesta del servidor, client.ts ya encoló el POST en offline_sync_queue
            if (isAxiosError(e) && !e.response) {
                Vibration.vibrate([0, 80, 40, 80]);
                recordLocalCount(stockroom || '01', countRecord, true);
                resetFormAfterSave();
                return;
            }

            console.error('Error guardando conteo W2W:', e);
            Vibration.vibrate([0, 200, 100, 200]);
            const msg = isAxiosError(e)
                ? (e.response?.data as { detail?: string } | undefined)
                      ?.detail || 'No se pudo registrar el conteo W2W.'
                : 'No se pudo registrar el conteo W2W.';
            if (
                msg.includes('sesión') ||
                msg.includes('cerrada') ||
                msg.includes('existe')
            ) {
                fetchActiveSession();
            }
            Alert.alert('Error al Guardar', msg);
        } finally {
            setIsSaving(false);
        }
    };

    // Confirm Overwrite Correction from Modal 2
    const handleConfirmCorrection = async () => {
        if (!correctionModalData) return;
        const inputQty = parseInt(correctionQty, 10);
        if (correctionMode === 'add') {
            if (isNaN(inputQty) || inputQty <= 0) {
                Alert.alert(
                    'Validación',
                    'Ingrese una cantidad entera mayor a 0 para sumar.'
                );
                return;
            }
        } else if (isNaN(inputQty) || inputQty < 0) {
            Alert.alert(
                'Validación',
                'Ingrese una cantidad entera válida (>= 0).'
            );
            return;
        }

        const newQty =
            correctionMode === 'add'
                ? correctionModalData.previous_qty + inputQty
                : inputQty;

        const currentSessionId = activeSessionId || activeSessionIdRef.current;
        if (!currentSessionId) {
            Alert.alert(
                'Sin Sesión Activa',
                'No tienes una sesión de inventario activa.'
            );
            return;
        }

        setIsSaving(true);
        const nowIso = new Date().toISOString();
        const { item_code, counted_location, description: desc, bin_location_system } =
            correctionModalData;

        const isAddMode = correctionMode === 'add';
        const payload = {
            session_id: currentSessionId,
            stockroom: stockroom || '01',
            item_code,
            // En modo suma se envía el delta (inputQty) con add_to_existing=true
            // para que el backend sume al registro propio o cree uno nuevo si el previo es de otro operador.
            counted_qty: isAddMode ? inputQty : newQty,
            counted_location,
            description: desc || 'N/A',
            bin_location_system: bin_location_system || 'N/A',
            timestamp: nowIso,
            overwrite: !isAddMode,
            add_to_existing: isAddMode,
            stage: stageRef.current,
        };

        const countRecord: CountedItemRecord = {
            item_code,
            counted_location,
            counted_qty: newQty,
            description: desc || 'N/A',
            bin_location_system: bin_location_system || 'N/A',
            timestamp: nowIso,
            session_id: currentSessionId,
            stage: stageRef.current,
        };

        const finishCorrection = (finalQty: number = newQty) => {
            // En fase >= 2 reflejar la corrección en la lista de reconteo
            if (stageRef.current >= 2) {
                markItemRecounted(bin_location_system, item_code, finalQty);
            }
            setCorrectionModalData(null);
            setCorrectionQty('');
            setItemCode('');
            setDescription('');
            setBinSys('');
            setItemData(null);
            setCountedQty('');
            setTimeout(() => itemInputRef.current?.focus(), 150);
        };

        if (!isConnectedRef.current) {
            try {
                await queueRequest('/api/w2w/save_count', 'post', payload);
                eventEmitter.emit(EVENTS.SYNC_NEEDED);
                Vibration.vibrate([0, 80, 40, 80]);
                recordLocalCount(stockroom || '01', countRecord, true);
                finishCorrection(newQty);
            } finally {
                setIsSaving(false);
            }
            return;
        }

        try {
            const res = await client.post('/api/w2w/save_count', payload);
            if (res.status === 200 || res.status === 201) {
                const resolvedTotal =
                    typeof res.data?.total_qty === 'number'
                        ? res.data.total_qty
                        : newQty;
                Vibration.vibrate([0, 100, 50, 100]);
                recordLocalCount(
                    stockroom || '01',
                    { ...countRecord, counted_qty: resolvedTotal },
                    false
                );
                finishCorrection(resolvedTotal);
                fetchSummary();
                if (stageRef.current >= 2) fetchRecounts();
            }
        } catch (e) {
            if (isAxiosError(e) && !e.response) {
                Vibration.vibrate([0, 80, 40, 80]);
                recordLocalCount(stockroom || '01', countRecord, true);
                finishCorrection();
                return;
            }
            const msg = isAxiosError(e)
                ? (e.response?.data as { detail?: string } | undefined)
                      ?.detail || 'No se pudo actualizar el conteo.'
                : 'No se pudo actualizar el conteo.';
            Alert.alert('Error al Corregir', msg);
        } finally {
            setIsSaving(false);
        }
    };

    // Open Recount Capture Modal (Stage >= 2)
    const openRecountModal = (item: W2WItemData) => {
        setRecountModalItem(item);
        setRecountModalLoc(
            item.bin_location && item.bin_location !== 'N/A'
                ? item.bin_location
                : ''
        );
        setRecountModalQty('');
    };

    // Save Recount from Modal (Stage >= 2, supports offline queueing)
    const handleSaveRecountModal = async () => {
        if (!recountModalItem) return;
        const locClean = recountModalLoc.trim().toUpperCase();
        const qtyNum = parseInt(recountModalQty, 10);

        if (!locClean) {
            Alert.alert('Validación', 'Ingrese la ubicación física.');
            return;
        }
        if (allValidBinsRef.current.size > 0) {
            const stkKey = (stockroomRef.current || '01').toUpperCase();
            const stkBins = validBinsByStockroomRef.current[stkKey];
            const existsInMaster =
                (stkBins ? stkBins.has(locClean) : false) ||
                allValidBinsRef.current.has(locClean);
            if (!existsInMaster) {
                Vibration.vibrate([0, 120, 60, 120]);
                Alert.alert(
                    'Ubicación no válida',
                    `La ubicación "${locClean}" no corresponde al maestro de ubicaciones del almacén.`
                );
                return;
            }
        }
        if (isNaN(qtyNum) || qtyNum < 0) {
            Alert.alert(
                'Validación',
                'Ingrese una cantidad entera válida (>= 0).'
            );
            return;
        }

        const currentSessionId = activeSessionId || activeSessionIdRef.current;
        if (!currentSessionId) {
            Alert.alert('Sin Sesión', 'Inicie una sesión de inventario.');
            return;
        }

        const currentItem = recountModalItem;
        const codeClean = currentItem.item_code.trim().toUpperCase();
        const binSystem = currentItem.bin_location || 'N/A';
        const itemKey = buildRecountItemKey(currentItem.bin_location, codeClean);

        // Detección local de duplicados (funciona sin red): si el ítem ya fue
        // recontado en esta fase, pedir confirmación y enviar como corrección.
        const latestItem =
            recountItems.find(
                (it) =>
                    buildRecountItemKey(it.bin_location, it.item_code) ===
                    itemKey
            ) || currentItem;
        const localMark = recountMarksRef.current[itemKey];
        const alreadyRecounted =
            Boolean(latestItem.is_recounted) ||
            (localMark !== undefined && localMark.stage === stageRef.current);
        if (alreadyRecounted) {
            Vibration.vibrate([0, 80, 50, 80]);
            setRecountModalItem(null);
            setDuplicatePrompt({
                item_code: codeClean,
                counted_location: locClean,
                previous_qty: Number(
                    localMark?.qty ?? latestItem.counted_qty_in_stage ?? 0
                ),
                description: currentItem.description || 'N/A',
                bin_location_system: binSystem,
                stage: stageRef.current,
                attempted_qty: qtyNum,
            });
            return;
        }

        setIsSaving(true);
        const payload = {
            session_id: currentSessionId,
            stockroom: stockroom || '01',
            item_code: codeClean,
            counted_qty: qtyNum,
            counted_location: locClean,
            description: currentItem.description || 'N/A',
            bin_location_system: binSystem,
            timestamp: new Date().toISOString(),
            stage: stageRef.current,
        };

        if (!isConnectedRef.current) {
            try {
                await queueRequest('/api/w2w/save_count', 'post', payload);
                eventEmitter.emit(EVENTS.SYNC_NEEDED);
                Vibration.vibrate([0, 80, 40, 80]);
                markItemRecounted(currentItem.bin_location, codeClean, qtyNum);
                setRecountModalItem(null);
            } finally {
                setIsSaving(false);
            }
            return;
        }

        try {
            const res = await client.post('/api/w2w/save_count', payload);
            if (res.status === 200 || res.status === 201) {
                Vibration.vibrate([0, 100, 50, 100]);
                markItemRecounted(currentItem.bin_location, codeClean, qtyNum);
                setRecountModalItem(null);
                fetchSummary();
                fetchRecounts();
            }
        } catch (e) {
            if (isAxiosError(e) && e.response?.status === 409) {
                const errData = (e.response.data || {}) as {
                    existing_qty?: number;
                    existing_username?: string;
                    stage?: number;
                };
                Vibration.vibrate([0, 120, 60, 120]);
                setRecountModalItem(null);
                setDuplicatePrompt({
                    item_code: codeClean,
                    counted_location: locClean,
                    previous_qty: Number(errData.existing_qty ?? 0),
                    description: currentItem.description || 'N/A',
                    bin_location_system: binSystem,
                    existing_username: errData.existing_username,
                    stage: errData.stage ?? stage,
                    attempted_qty: qtyNum,
                });
                return;
            }
            // Sin respuesta: client.ts ya encoló el POST en offline_sync_queue
            if (isAxiosError(e) && !e.response) {
                Vibration.vibrate([0, 80, 40, 80]);
                markItemRecounted(currentItem.bin_location, codeClean, qtyNum);
                setRecountModalItem(null);
                return;
            }
            const msg = isAxiosError(e)
                ? (e.response?.data as { detail?: string } | undefined)
                      ?.detail || 'No se pudo guardar el reconteo.'
                : 'No se pudo guardar el reconteo.';
            Alert.alert('Error al Guardar', msg);
        } finally {
            setIsSaving(false);
        }
    };

    const getStageBadgeInfo = (stg: number) => {
        switch (stg) {
            case 1:
                return {
                    label: 'ETAPA 1: CONTEO',
                    badgeStyle: styles.badgeStage1,
                    textStyle: styles.badgeTextStage1,
                };
            case 2:
                return {
                    label: 'ETAPA 2: RECONTEO',
                    badgeStyle: styles.badgeStage2,
                    textStyle: styles.badgeTextStage2,
                };
            case 3:
                return {
                    label: 'ETAPA 3: CONCILIACIÓN',
                    badgeStyle: styles.badgeStage3,
                    textStyle: styles.badgeTextStage3,
                };
            case 4:
                return {
                    label: 'ETAPA 4: VERIFICACIÓN',
                    badgeStyle: styles.badgeStage4,
                    textStyle: styles.badgeTextStage4,
                };
            case 0:
            default:
                return {
                    label: 'INACTIVO / SIN ETAPA',
                    badgeStyle: styles.badgeStage0,
                    textStyle: styles.badgeTextStage0,
                };
        }
    };

    const stageInfo = getStageBadgeInfo(stage);
    const recountedTotalCount = recountItems.filter((it) => it.is_recounted).length;
    const pendingTotalCount = recountItems.length - recountedTotalCount;
    const recountSearchClean = recountSearch.trim().toUpperCase();
    const filteredRecountItems = recountItems.filter((it) => {
        if (recountFilterTab === 'pending' && it.is_recounted) return false;
        if (!recountSearchClean) return true;
        return (
            (it.item_code || '').toUpperCase().includes(recountSearchClean) ||
            (it.bin_location || '')
                .toUpperCase()
                .includes(recountSearchClean) ||
            (it.description || '').toUpperCase().includes(recountSearchClean)
        );
    });

    if (!hasConfirmedStockroom) {
        return (
            <KeyboardAvoidingView
                behavior={Platform.OS === 'ios' ? 'padding' : undefined}
                style={styles.container}
            >
                <ScrollView
                    contentContainerStyle={styles.scrollContent}
                    keyboardShouldPersistTaps="handled"
                >
                    <View style={styles.stockroomGateCard}>
                        <View style={styles.stockroomGateHeader}>
                            <View style={styles.stockroomGateIconWrap}>
                                <Icon
                                    name="warehouse"
                                    size={26}
                                    color={fluent.colors.primary}
                                />
                            </View>
                            <View style={styles.flexOne}>
                                <Text style={styles.stockroomGateTitle}>
                                    SELECCIONAR BODEGA
                                </Text>
                                <Text style={styles.stockroomGateSubtitle}>
                                    Elige la bodega donde vas a contar antes de
                                    habilitar el formulario de ingreso.
                                </Text>
                            </View>
                        </View>

                        <View style={styles.stockroomGateToolbar}>
                            <Text style={styles.stockroomGateCount}>
                                {availableStockrooms.length} bodega(s)
                                disponible(s)
                            </Text>
                            <TouchableOpacity
                                style={styles.stockroomRefreshBtn}
                                onPress={fetchStockrooms}
                                disabled={loadingStockrooms}
                            >
                                {loadingStockrooms ? (
                                    <ActivityIndicator
                                        size="small"
                                        color={fluent.colors.primary}
                                    />
                                ) : (
                                    <>
                                        <Icon
                                            name="refresh"
                                            size={15}
                                            color={fluent.colors.primary}
                                        />
                                        <Text
                                            style={
                                                styles.stockroomRefreshText
                                            }
                                        >
                                            Actualizar
                                        </Text>
                                    </>
                                )}
                            </TouchableOpacity>
                        </View>

                        {/* Lista de bodegas */}
                        {loadingStockrooms &&
                        availableStockrooms.length === 0 ? (
                            <ActivityIndicator
                                size="large"
                                color={fluent.colors.primary}
                                style={styles.recountLoader}
                            />
                        ) : availableStockrooms.length === 0 ? (
                            <View style={styles.stockroomEmptyBox}>
                                <Icon
                                    name="store-search-outline"
                                    size={32}
                                    color={fluent.colors.neutralTertiary}
                                />
                                <Text style={styles.stockroomEmptyText}>
                                    No hay bodegas disponibles.
                                </Text>
                            </View>
                        ) : (
                            <View style={styles.stockroomGateList}>
                                {availableStockrooms.map((stk) => {
                                    const isLastUsed = stk === stockroom;
                                    const stg = stagesByStockroom[stk];
                                    const stgLabel =
                                        stg === undefined
                                            ? ''
                                            : stg === 0
                                              ? 'Sin iniciar'
                                              : `Fase ${stg}`;
                                    return (
                                        <TouchableOpacity
                                            key={stk}
                                            style={[
                                                styles.modalOption,
                                                isLastUsed &&
                                                    styles.modalOptionSelected,
                                            ]}
                                            onPress={() =>
                                                handleSelectStockroom(stk)
                                            }
                                            activeOpacity={0.7}
                                        >
                                            <View
                                                style={
                                                    styles.modalOptionTextWrap
                                                }
                                            >
                                                <View
                                                    style={
                                                        styles.stockroomOptionRow
                                                    }
                                                >
                                                    <Text
                                                        style={[
                                                            styles.modalOptionTitle,
                                                            isLastUsed &&
                                                                styles.modalOptionTitleSelected,
                                                        ]}
                                                    >
                                                        Bodega {stk}
                                                    </Text>
                                                    {isLastUsed && (
                                                        <View
                                                            style={
                                                                styles.lastUsedBadge
                                                            }
                                                        >
                                                            <Text
                                                                style={
                                                                    styles.lastUsedBadgeText
                                                                }
                                                            >
                                                                Última usada
                                                            </Text>
                                                        </View>
                                                    )}
                                                </View>
                                                {stgLabel !== '' && (
                                                    <Text
                                                        style={[
                                                            styles.modalOptionSub,
                                                            stg === 0
                                                                ? styles.modalOptionSubInactive
                                                                : styles.modalOptionSubActive,
                                                        ]}
                                                    >
                                                        {stgLabel}
                                                    </Text>
                                                )}
                                            </View>
                                            <Icon
                                                name="chevron-right"
                                                size={22}
                                                color={fluent.colors.primary}
                                            />
                                        </TouchableOpacity>
                                    );
                                })}
                            </View>
                        )}
                    </View>
                </ScrollView>
            </KeyboardAvoidingView>
        );
    }

    return (
        <KeyboardAvoidingView
            behavior={Platform.OS === 'ios' ? 'padding' : undefined}
            style={styles.container}
        >
            <View style={styles.headerWrapper}>
                {/* Header Banner Active Stage (Compacto) */}
                <View style={styles.stageHeader}>
                    <View style={styles.stageTitleRow}>
                        <Icon name="warehouse" size={17} color="#0284c7" />
                        <Text style={styles.stageTitleText} numberOfLines={1}>
                            INVENTARIO
                        </Text>
                        <View style={styles.stockroomPill}>
                            <Text style={styles.stockroomPillText}>
                                BOD {stockroom}
                            </Text>
                        </View>
                        <View style={[styles.badge, stageInfo.badgeStyle]}>
                            <Text
                                style={[styles.badgeText, stageInfo.textStyle]}
                            >
                                {stageInfo.label}
                            </Text>
                        </View>
                    </View>

                    {/* Fila compacta: Catálogo offline + Sesión activa */}
                    <View style={styles.headerMetaRow}>
                        <View style={styles.cacheStatusInline}>
                            <Icon
                                name={
                                    syncingMaster
                                        ? 'cloud-sync-outline'
                                        : 'database-check-outline'
                                }
                                size={13}
                                color={fluent.colors.neutralSecondary}
                            />
                            <Text style={styles.cacheStatusText}>
                                {syncingMaster
                                    ? 'Sincronizando...'
                                    : 'Catálogo offline'}
                            </Text>
                            <TouchableOpacity
                                onPress={() => syncMasterCatalog(stockroom)}
                                disabled={syncingMaster}
                            >
                                <Text style={styles.cacheSyncLink}>
                                    Actualizar
                                </Text>
                            </TouchableOpacity>
                        </View>

                        {stage > 0 && activeSession && (
                            <TouchableOpacity
                                style={styles.sessionCompactPill}
                                onPress={handleCloseSession}
                                disabled={loadingSession}
                                activeOpacity={0.7}
                            >
                                <View style={styles.sessionStatusDot} />
                                <Text style={styles.sessionCompactText}>
                                    #{activeSession.id || activeSession.session_id}
                                </Text>
                                {loadingSession ? (
                                    <ActivityIndicator
                                        size="small"
                                        color="#065f46"
                                        style={styles.sessionSpinner}
                                    />
                                ) : (
                                    <Icon
                                        name="close-circle-outline"
                                        size={13}
                                        color="#065f46"
                                    />
                                )}
                            </TouchableOpacity>
                        )}
                    </View>
                </View>
            </View>

                {stage >= 2 && activeSession ? (
                    <View style={styles.recountScreenCard}>
                        <View style={styles.recountScreenHeader}>
                            <View style={styles.flexOne}>
                                <Text style={styles.recountScreenTitle}>
                                    Lista de Ítems a{' '}
                                    {stage === 4 ? 'Verificar' : 'Recontar'} —
                                    Fase 0{stage}
                                </Text>
                                <Text style={styles.recountScreenSub}>
                                    {recountedTotalCount} de{' '}
                                    {recountItems.length}{' '}
                                    {stage === 4 ? 'verificados' : 'recontados'}{' '}
                                    ({pendingTotalCount} pendientes)
                                </Text>
                            </View>
                            <TouchableOpacity
                                onPress={() => fetchRecounts()}
                                disabled={loadingRecounts}
                                style={styles.recountRefreshBtn}
                            >
                                {loadingRecounts ? (
                                    <ActivityIndicator
                                        size="small"
                                        color={fluent.colors.primary}
                                    />
                                ) : (
                                    <Icon
                                        name="refresh"
                                        size={18}
                                        color={fluent.colors.primary}
                                    />
                                )}
                            </TouchableOpacity>
                        </View>

                        {/* Buscador SKU o Ubicación */}
                        <View style={styles.recountSearchRow}>
                            <View style={styles.recountSearchBox}>
                                <Icon
                                    name="magnify"
                                    size={17}
                                    color={fluent.colors.neutralSecondary}
                                />
                                <TextInput
                                    style={styles.recountSearchInput}
                                    value={recountSearch}
                                    onChangeText={setRecountSearch}
                                    onSubmitEditing={(e) =>
                                        handleRecountSearchSubmit(
                                            e.nativeEvent.text
                                        )
                                    }
                                    returnKeyType="search"
                                    placeholder="Escanear o buscar SKU / Ubicación..."
                                    placeholderTextColor={
                                        fluent.colors.neutralTertiary
                                    }
                                    autoCapitalize="characters"
                                    autoCorrect={false}
                                />
                                {recountSearch.length > 0 && (
                                    <TouchableOpacity
                                        onPress={() => setRecountSearch('')}
                                    >
                                        <Icon
                                            name="close-circle"
                                            size={17}
                                            color={
                                                fluent.colors.neutralTertiary
                                            }
                                        />
                                    </TouchableOpacity>
                                )}
                            </View>
                            <TouchableOpacity
                                style={styles.recountScanBtn}
                                onPress={() => {
                                    setScanTarget('item');
                                    setScannerOpen(true);
                                }}
                                activeOpacity={0.7}
                            >
                                <Icon
                                    name="barcode-scan"
                                    size={26}
                                    color={fluent.colors.primary}
                                />
                            </TouchableOpacity>
                        </View>

                        {/* Tabs Pendientes / Todos */}
                        <View style={styles.recountTabsRow}>
                            <TouchableOpacity
                                style={[
                                    styles.recountTabBtn,
                                    recountFilterTab === 'pending' &&
                                        styles.recountTabBtnActive,
                                ]}
                                onPress={() => setRecountFilterTab('pending')}
                            >
                                <Text
                                    style={[
                                        styles.recountTabText,
                                        recountFilterTab === 'pending' &&
                                            styles.recountTabTextActive,
                                    ]}
                                >
                                    Pendientes ({pendingTotalCount})
                                </Text>
                            </TouchableOpacity>
                            <TouchableOpacity
                                style={[
                                    styles.recountTabBtn,
                                    recountFilterTab === 'all' &&
                                        styles.recountTabBtnActive,
                                ]}
                                onPress={() => setRecountFilterTab('all')}
                            >
                                <Text
                                    style={[
                                        styles.recountTabText,
                                        recountFilterTab === 'all' &&
                                            styles.recountTabTextActive,
                                    ]}
                                >
                                    Todos ({recountItems.length})
                                </Text>
                            </TouchableOpacity>
                        </View>

                        <FlatList
                            data={filteredRecountItems}
                            keyExtractor={(item, idx) =>
                                `${item.item_code}_${idx}`
                            }
                            style={styles.recountFlatList}
                            keyboardShouldPersistTaps="handled"
                            initialNumToRender={20}
                            maxToRenderPerBatch={20}
                            windowSize={5}
                            ListEmptyComponent={
                                loadingRecounts ? (
                                    <ActivityIndicator
                                        size="small"
                                        color={fluent.colors.primary}
                                        style={styles.recountLoader}
                                    />
                                ) : (
                                    <Text style={styles.emptyRecountText}>
                                        No hay ítems para mostrar en sus
                                        pasillos asignados.
                                    </Text>
                                )
                            }
                            renderItem={({ item }) => (
                                <View style={styles.recountTableRow}>
                                    <View style={styles.flexOne}>
                                        <View style={styles.recountTopLine}>
                                            <Text
                                                selectable
                                                style={styles.recountSku}
                                            >
                                                {item.item_code}
                                            </Text>
                                            <View style={styles.recountBinBadge}>
                                                <Text
                                                    selectable
                                                    style={
                                                        styles.recountBinText
                                                    }
                                                >
                                                    {item.bin_location || 'N/A'}
                                                </Text>
                                            </View>
                                            <View
                                                style={[
                                                    styles.recountStatusBadge,
                                                    item.is_recounted
                                                        ? styles.recountStatusDone
                                                        : styles.recountStatusPending,
                                                ]}
                                            >
                                                <Text
                                                    style={[
                                                        styles.recountStatusText,
                                                        item.is_recounted
                                                            ? styles.recountStatusTextDone
                                                            : styles.recountStatusTextPending,
                                                    ]}
                                                >
                                                    {item.is_recounted
                                                        ? 'RECONTADO'
                                                        : 'PENDIENTE'}
                                                </Text>
                                            </View>
                                        </View>
                                        <Text
                                            style={styles.recountDesc}
                                            numberOfLines={2}
                                        >
                                            {item.description || 'N/A'}
                                        </Text>
                                        {stage === 4 && (
                                            <View
                                                style={styles.stage4HistoryBox}
                                            >
                                                <Text
                                                    style={
                                                        styles.stage4HistoryBold
                                                    }
                                                >
                                                    Sist:{' '}
                                                    {item.system_qty ?? 0}
                                                </Text>
                                                <Text
                                                    style={
                                                        styles.stage4HistoryText
                                                    }
                                                >
                                                    E1: {item.c1 ?? '-'}
                                                </Text>
                                                <Text
                                                    style={
                                                        styles.stage4HistoryText
                                                    }
                                                >
                                                    E2: {item.c2 ?? '-'}
                                                </Text>
                                                <Text
                                                    style={
                                                        styles.stage4HistoryText
                                                    }
                                                >
                                                    E3: {item.c3 ?? '-'}
                                                </Text>
                                            </View>
                                        )}
                                    </View>
                                    <TouchableOpacity
                                        style={styles.recountActionBtn}
                                        onPress={() => openRecountModal(item)}
                                    >
                                        <Text
                                            style={styles.recountActionBtnText}
                                        >
                                            {stage === 4
                                                ? 'VERIFICAR'
                                                : 'RECONTAR'}
                                        </Text>
                                    </TouchableOpacity>
                                </View>
                            )}
                        />
                    </View>
                ) : (
                    <ScrollView
                        contentContainerStyle={styles.scrollContent}
                        keyboardShouldPersistTaps="handled"
                    >
                        {stage === 0 ? (
                    <View style={styles.inactiveCard}>
                        <View style={styles.inactiveIconCircle}>
                            <Icon
                                name="warehouse-off"
                                size={48}
                                color="#64748b"
                            />
                        </View>
                        <Text style={styles.inactiveTitle}>
                            Sin Inventario Activo en Bodega {stockroom}
                        </Text>
                        <Text style={styles.inactiveDesc}>
                            Actualmente no hay ninguna etapa de inventario
                            Wall-to-Wall iniciada para la Bodega {stockroom}.
                            Puedes cambiar de bodega arriba o pedir al
                            administrador que active la Etapa 1 en Admin
                            Inventory.
                        </Text>
                        <View style={styles.inactiveActions}>
                            <TouchableOpacity
                                style={styles.verifyBtn}
                                onPress={() => {
                                    fetchStockrooms();
                                    fetchSummary();
                                }}
                                disabled={loadingSummary}
                            >
                                {loadingSummary ? (
                                    <ActivityIndicator
                                        size="small"
                                        color="#0284c7"
                                    />
                                ) : (
                                    <>
                                        <Icon
                                            name="refresh"
                                            size={18}
                                            color="#0284c7"
                                        />
                                        <Text style={styles.verifyBtnText}>
                                            VERIFICAR SERVIDOR
                                        </Text>
                                    </>
                                )}
                            </TouchableOpacity>
                            <TouchableOpacity
                                style={styles.backBtn}
                                onPress={() => setHasConfirmedStockroom(false)}
                            >
                                <Icon
                                    name="swap-horizontal"
                                    size={18}
                                    color="#64748b"
                                />
                                <Text style={styles.backBtnText}>
                                    SELECCIONAR OTRA BODEGA
                                </Text>
                            </TouchableOpacity>
                            {navigation && (
                                <TouchableOpacity
                                    style={styles.backBtn}
                                    onPress={() => navigation.goBack()}
                                >
                                    <Icon
                                        name="arrow-left"
                                        size={18}
                                        color="#64748b"
                                    />
                                    <Text style={styles.backBtnText}>
                                        VOLVER AL DASHBOARD
                                    </Text>
                                </TouchableOpacity>
                            )}
                        </View>
                    </View>
                ) : !activeSession ? (
                    <View style={styles.inactiveCard}>
                        <View style={styles.startSessionIconCircle}>
                            <Icon
                                name="play-circle-outline"
                                size={48}
                                color={fluent.colors.primary}
                            />
                        </View>
                        <Text style={styles.inactiveTitle}>
                            Iniciar Sesión — Bodega {stockroom}
                        </Text>
                        <Text style={styles.inactiveDesc}>
                            Inicia una sesión de inventario en la Bodega{' '}
                            {stockroom} para habilitar el formulario de captura
                            física.
                        </Text>
                        <View style={styles.inactiveActions}>
                            <TouchableOpacity
                                style={styles.startSessionMainBtn}
                                onPress={handleStartSession}
                                disabled={loadingSession}
                            >
                                {loadingSession ? (
                                    <ActivityIndicator
                                        size="small"
                                        color={fluent.colors.white}
                                    />
                                ) : (
                                    <>
                                        <Icon
                                            name="play"
                                            size={18}
                                            color={fluent.colors.white}
                                        />
                                        <Text
                                            style={
                                                styles.startSessionMainBtnText
                                            }
                                        >
                                            INICIAR SESIÓN (BODEGA {stockroom})
                                        </Text>
                                    </>
                                )}
                            </TouchableOpacity>
                            <TouchableOpacity
                                style={styles.backBtn}
                                onPress={() => setHasConfirmedStockroom(false)}
                                disabled={loadingSession}
                            >
                                <Icon
                                    name="swap-horizontal"
                                    size={18}
                                    color="#64748b"
                                />
                                <Text style={styles.backBtnText}>
                                    CAMBIAR DE BODEGA
                                </Text>
                            </TouchableOpacity>
                        </View>
                    </View>
                ) : (
                    <>
                        {!locationModalOpen ? (
                            /* Paso 1: Pantalla para Escanear o Ingresar Ubicación (BIN) */
                            <View style={styles.card}>
                                <View style={styles.inputGroup}>
                                    <Text style={styles.label}>
                                        ESCANEAR O INGRESAR UBICACIÓN (BIN) *
                                    </Text>
                                    <View style={styles.inputRow}>
                                        <TextInput
                                            ref={locationInputRef}
                                            style={styles.inputBin}
                                            value={countedLocation}
                                            onChangeText={(val) =>
                                                setCountedLocation(
                                                    val.toUpperCase()
                                                )
                                            }
                                            placeholder="Escanee o escriba la ubicación"
                                            autoCapitalize="characters"
                                            returnKeyType="go"
                                            onSubmitEditing={() =>
                                                handleEnterLocation()
                                            }
                                        />
                                        <TouchableOpacity
                                            style={styles.scanIconButton}
                                            onPress={() => {
                                                setScanTarget('location');
                                                setScannerOpen(true);
                                            }}
                                            disabled={checkingLocation}
                                        >
                                            <Icon
                                                name="barcode-scan"
                                                size={24}
                                                color={
                                                    fluent.colors.neutralPrimary
                                                }
                                            />
                                        </TouchableOpacity>
                                    </View>
                                </View>

                                <TouchableOpacity
                                    style={[
                                        styles.saveButton,
                                        checkingLocation &&
                                            styles.saveButtonDisabled,
                                    ]}
                                    onPress={() => handleEnterLocation()}
                                    disabled={checkingLocation}
                                >
                                    {checkingLocation ? (
                                        <ActivityIndicator
                                            size="small"
                                            color="#fff"
                                        />
                                    ) : (
                                        <>
                                            <Icon
                                                name="map-marker-check-outline"
                                                size={22}
                                                color="#fff"
                                            />
                                            <Text style={styles.saveButtonText}>
                                                INGRESAR A UBICACIÓN
                                            </Text>
                                        </>
                                    )}
                                </TouchableOpacity>
                            </View>
                        ) : (
                            /* Paso 2: Pantalla de Escaneo de Ítem, Cantidad y Cierre de Ubicación */
                            <View style={styles.card}>
                                <View style={styles.locationModalHeader}>
                                    <View style={styles.locationModalBadge}>
                                        <Icon
                                            name="map-marker"
                                            size={18}
                                            color={fluent.colors.primary}
                                        />
                                        <Text style={styles.locationModalTitle}>
                                            UBICACIÓN: {countedLocation}
                                        </Text>
                                    </View>
                                </View>
                                        {/* 1. Código de Producto (SKU / EAN) */}
                                        <View style={styles.inputGroup}>
                                            <Text style={styles.label}>
                                                1. CÓDIGO PRODUCTO (SKU / EAN) *
                                            </Text>
                                            <View style={styles.inputRow}>
                                                <TextInput
                                                    ref={itemInputRef}
                                                    style={styles.inputSku}
                                                    value={itemCode}
                                                    onChangeText={(val) =>
                                                        setItemCode(
                                                            val.toUpperCase()
                                                        )
                                                    }
                                                    placeholder="Escanee o ingrese SKU"
                                                    autoCapitalize="characters"
                                                    onSubmitEditing={() =>
                                                        handleSearchItem()
                                                    }
                                                />
                                                <TouchableOpacity
                                                    style={styles.searchBtn}
                                                    onPress={() =>
                                                        handleSearchItem()
                                                    }
                                                    disabled={loadingItem}
                                                >
                                                    {loadingItem ? (
                                                        <ActivityIndicator
                                                            size="small"
                                                            color="#fff"
                                                        />
                                                    ) : (
                                                        <Icon
                                                            name="magnify"
                                                            size={22}
                                                            color="#fff"
                                                        />
                                                    )}
                                                </TouchableOpacity>
                                                <TouchableOpacity
                                                    style={
                                                        styles.scanIconButton
                                                    }
                                                    onPress={() => {
                                                        setScanTarget('item');
                                                        setScannerOpen(true);
                                                    }}
                                                >
                                                    <Icon
                                                        name="barcode-scan"
                                                        size={24}
                                                        color={
                                                            fluent.colors
                                                                .neutralPrimary
                                                        }
                                                    />
                                                </TouchableOpacity>
                                            </View>
                                        </View>

                                        {/* Ficha de Información del Ítem */}
                                        {itemData && (
                                            <View style={styles.itemInfoCard}>
                                                <View
                                                    style={styles.itemInfoRow}
                                                >
                                                    <Text
                                                        selectable
                                                        style={
                                                            styles.itemInfoCode
                                                        }
                                                    >
                                                        {itemData.item_code}
                                                    </Text>
                                                    <View
                                                        style={[
                                                            styles.itemTag,
                                                            itemData.in_master !==
                                                            false
                                                                ? styles.tagMaster
                                                                : styles.tagFound,
                                                        ]}
                                                    >
                                                        <Text
                                                            style={
                                                                styles.tagText
                                                            }
                                                        >
                                                            {itemData.in_master !==
                                                            false
                                                                ? 'CATALOGADO'
                                                                : itemData.in_wms_master
                                                                ? 'HALLAZGO WMS (SALDO 0)'
                                                                : 'NO CATALOGADO'}
                                                        </Text>
                                                    </View>
                                                </View>
                                                <Text
                                                    style={styles.itemInfoDesc}
                                                    numberOfLines={3}
                                                >
                                                    {description}
                                                </Text>
                                                {(() => {
                                                    const normalizedUnit = (
                                                        itemData.stock_unit ||
                                                        ''
                                                    )
                                                        .trim()
                                                        .toUpperCase();
                                                    const isNonEa =
                                                        normalizedUnit !== 'EA';
                                                    return (
                                                        <View
                                                            style={
                                                                styles.itemUnitRow
                                                            }
                                                        >
                                                            <Text
                                                                style={
                                                                    styles.itemUnitLabel
                                                                }
                                                            >
                                                                Unidad de
                                                                medida:
                                                            </Text>
                                                            <View
                                                                style={[
                                                                    styles.itemUnitBadge,
                                                                    isNonEa &&
                                                                        styles.itemUnitBadgeAlert,
                                                                ]}
                                                            >
                                                                <Text
                                                                    style={[
                                                                        styles.itemUnitValue,
                                                                        isNonEa &&
                                                                            styles.itemUnitValueAlert,
                                                                    ]}
                                                                >
                                                                    {normalizedUnit ||
                                                                        'N/A'}
                                                                </Text>
                                                            </View>
                                                        </View>
                                                    );
                                                })()}
                                                <View
                                                    style={styles.itemMetaRow}
                                                >
                                                    <Text
                                                        style={
                                                            styles.itemMetaText
                                                        }
                                                    >
                                                        BIN Sistema:{' '}
                                                        <Text
                                                            style={
                                                                styles.metaBold
                                                            }
                                                        >
                                                            {binSys}
                                                        </Text>
                                                    </Text>
                                                </View>
                                            </View>
                                        )}

                                        {/* 2. Cantidad Contada */}
                                        <View style={styles.inputGroup}>
                                            <Text style={styles.label}>
                                                2. CANTIDAD FÍSICA CONTADA *
                                            </Text>
                                            <View style={styles.qtyContainer}>
                                                <TextInput
                                                    ref={qtyInputRef}
                                                    style={styles.inputQty}
                                                    value={countedQty}
                                                    onChangeText={setCountedQty}
                                                    onFocus={() => {
                                                        const raw =
                                                            itemCode.trim();
                                                        if (
                                                            !raw ||
                                                            loadingItem
                                                        )
                                                            return;
                                                        const parsed =
                                                            parseBarcode(raw);
                                                        const normalized = (
                                                            parsed.itemCode ||
                                                            raw
                                                        )
                                                            .trim()
                                                            .toUpperCase();
                                                        if (
                                                            normalized &&
                                                            (!itemData ||
                                                                itemData.item_code
                                                                    .trim()
                                                                    .toUpperCase() !==
                                                                    normalized)
                                                        ) {
                                                            handleSearchItem(
                                                                raw,
                                                                {
                                                                    skipFocusQty:
                                                                        true,
                                                                }
                                                            );
                                                        }
                                                    }}
                                                    placeholder="0"
                                                    keyboardType="number-pad"
                                                    selectTextOnFocus={true}
                                                    returnKeyType="done"
                                                    onSubmitEditing={
                                                        handleSaveCount
                                                    }
                                                />
                                            </View>
                                        </View>

                                        {/* Botón de Enviar Conteo W2W */}
                                        <TouchableOpacity
                                            style={[
                                                styles.saveButton,
                                                isSaving &&
                                                    styles.saveButtonDisabled,
                                            ]}
                                            onPress={handleSaveCount}
                                            disabled={
                                                isSaving || closingLocation
                                            }
                                        >
                                            {isSaving ? (
                                                <ActivityIndicator
                                                    size="small"
                                                    color="#fff"
                                                />
                                            ) : (
                                                <>
                                                    <Icon
                                                        name="check-circle-outline"
                                                        size={22}
                                                        color="#fff"
                                                    />
                                                    <Text
                                                        style={
                                                            styles.saveButtonText
                                                        }
                                                    >
                                                        REGISTRAR CONTEO W2W
                                                    </Text>
                                                </>
                                            )}
                                        </TouchableOpacity>

                                        {/* Botón Cerrar Ubicación (debajo de Registrar Conteo) */}
                                        <TouchableOpacity
                                            style={[
                                                styles.closeLocationBtn,
                                                closingLocation &&
                                                    styles.saveButtonDisabled,
                                            ]}
                                            onPress={handleConfirmCloseLocation}
                                            disabled={
                                                isSaving || closingLocation
                                            }
                                        >
                                            {closingLocation ? (
                                                <ActivityIndicator
                                                    size="small"
                                                    color="#b91c1c"
                                                />
                                            ) : (
                                                <>
                                                    <Icon
                                                        name="lock-check-outline"
                                                        size={20}
                                                        color="#b91c1c"
                                                    />
                                                    <Text
                                                        style={
                                                            styles.closeLocationBtnText
                                                        }
                                                    >
                                                        CERRAR UBICACIÓN{' '}
                                                        {countedLocation}
                                                    </Text>
                                                </>
                                            )}
                                    </TouchableOpacity>
                                </View>
                            )}

                        {/* Ítems Escaneados en Ubicación (solo visible al entrar a la ubicación) */}
                        {locationModalOpen &&
                            (() => {
                                const currentLoc = countedLocation
                                    .trim()
                                    .toUpperCase();
                                const displayedCounts = recentCounts.filter(
                                    (c) =>
                                        c.counted_location
                                            .trim()
                                            .toUpperCase() === currentLoc
                                );

                                return (
                                    <View style={styles.historyCard}>
                                        <Text style={styles.historyTitle}>
                                            Ítems Escaneados en {currentLoc} (
                                            {displayedCounts.length})
                                        </Text>
                                        {displayedCounts.length === 0 ? (
                                            <Text style={styles.historyDesc}>
                                                Aún no hay ítems escaneados en
                                                esta ubicación.
                                            </Text>
                                        ) : (
                                            displayedCounts.map((c) => (
                                                <View
                                                    key={c.id}
                                                    style={styles.historyRow}
                                                >
                                                    <View
                                                        style={styles.flexOne}
                                                    >
                                                        <View
                                                            style={
                                                                styles.historySkuRow
                                                            }
                                                        >
                                                            <Text
                                                                selectable
                                                                style={
                                                                    styles.historySku
                                                                }
                                                            >
                                                                {c.item_code}
                                                            </Text>
                                                            {c.offline && (
                                                                <View
                                                                    style={
                                                                        styles.offlineBadge
                                                                    }
                                                                >
                                                                    <Text
                                                                        style={
                                                                            styles.offlineBadgeText
                                                                        }
                                                                    >
                                                                        COLA
                                                                        OFFLINE
                                                                    </Text>
                                                                </View>
                                                            )}
                                                        </View>
                                                        <Text
                                                            style={
                                                                styles.historyDesc
                                                            }
                                                            numberOfLines={1}
                                                        >
                                                            {c.description}
                                                        </Text>
                                                    </View>
                                                    <View
                                                        style={styles.alignEnd}
                                                    >
                                                        <Text
                                                            style={
                                                                styles.historyQty
                                                            }
                                                        >
                                                            {c.counted_qty} uds
                                                        </Text>
                                                        <Text
                                                            style={
                                                                styles.historyTime
                                                            }
                                                        >
                                                            {c.time}
                                                        </Text>
                                                    </View>
                                                </View>
                                            ))
                                        )}
                                    </View>
                                );
                            })()}
                    </>
                )}
                    </ScrollView>
                )}

            {/* Modal de Captura de Reconteo (Etapa >= 2) */}
            <Modal
                visible={recountModalItem !== null}
                transparent
                animationType="fade"
                onRequestClose={() => setRecountModalItem(null)}
            >
                <View style={styles.modalBackdrop}>
                    <View style={styles.modalCard}>
                        <View style={styles.modalHeader}>
                            <Text selectable style={styles.modalTitle}>
                                {stage === 4 ? 'Verificar' : 'Recontar'} —{' '}
                                <Text style={styles.recountModalCode}>
                                    {recountModalItem?.item_code}
                                </Text>
                            </Text>
                            <TouchableOpacity
                                onPress={() => setRecountModalItem(null)}
                            >
                                <Icon
                                    name="close"
                                    size={20}
                                    color={fluent.colors.neutralSecondary}
                                />
                            </TouchableOpacity>
                        </View>
                        <Text style={styles.recountModalDesc} numberOfLines={3}>
                            {recountModalItem?.description || 'N/A'}
                        </Text>
                        {recountModalItem &&
                            (() => {
                                const codeKey = (
                                    recountModalItem.item_code || ''
                                )
                                    .trim()
                                    .toUpperCase();
                                const rawUnit =
                                    recountModalItem.stock_unit ||
                                    masterCatalog[codeKey]?.stock_unit ||
                                    '';
                                const normalizedUnit = rawUnit
                                    .trim()
                                    .toUpperCase();
                                const isNonEa = normalizedUnit !== 'EA';
                                return (
                                    <View style={styles.itemUnitRow}>
                                        <Text style={styles.itemUnitLabel}>
                                            Unidad de medida:
                                        </Text>
                                        <View
                                            style={[
                                                styles.itemUnitBadge,
                                                isNonEa &&
                                                    styles.itemUnitBadgeAlert,
                                            ]}
                                        >
                                            <Text
                                                style={[
                                                    styles.itemUnitValue,
                                                    isNonEa &&
                                                        styles.itemUnitValueAlert,
                                                ]}
                                            >
                                                {normalizedUnit || 'N/A'}
                                            </Text>
                                        </View>
                                    </View>
                                );
                            })()}
                        {stage === 4 && recountModalItem && (
                            <View style={styles.stage4HistoryBox}>
                                <Text style={styles.stage4HistoryBold}>
                                    Sist: {recountModalItem.system_qty ?? 0}
                                </Text>
                                <Text style={styles.stage4HistoryText}>
                                    E1: {recountModalItem.c1 ?? '-'}
                                </Text>
                                <Text style={styles.stage4HistoryText}>
                                    E2: {recountModalItem.c2 ?? '-'}
                                </Text>
                                <Text style={styles.stage4HistoryText}>
                                    E3: {recountModalItem.c3 ?? '-'}
                                </Text>
                            </View>
                        )}
                        <Text style={styles.label}>UBICACIÓN FÍSICA (BIN) *</Text>
                        <TextInput
                            style={styles.recountModalInput}
                            value={recountModalLoc}
                            onChangeText={(v) =>
                                setRecountModalLoc(v.toUpperCase())
                            }
                            autoCapitalize="characters"
                            placeholder="Ej. A01-01"
                        />
                        <Text style={styles.label}>CANTIDAD CONTADA *</Text>
                        <TextInput
                            style={styles.recountModalInput}
                            value={recountModalQty}
                            onChangeText={setRecountModalQty}
                            keyboardType="numeric"
                            placeholder="0"
                            autoFocus
                            onSubmitEditing={handleSaveRecountModal}
                        />
                        <TouchableOpacity
                            style={[
                                styles.saveButton,
                                isSaving && styles.saveButtonDisabled,
                            ]}
                            onPress={handleSaveRecountModal}
                            disabled={isSaving}
                        >
                            {isSaving ? (
                                <ActivityIndicator
                                    size="small"
                                    color="#fff"
                                />
                            ) : (
                                <Text style={styles.saveButtonText}>
                                    GUARDAR RECONTEO
                                </Text>
                            )}
                        </TouchableOpacity>
                    </View>
                </View>
            </Modal>

            {/* Selector de Bodega Modal */}
            <Modal
                visible={stockroomModalOpen}
                transparent
                animationType="fade"
                onRequestClose={() => setStockroomModalOpen(false)}
            >
                <View style={styles.modalBackdrop}>
                    <View style={styles.modalCard}>
                        <View style={styles.modalHeader}>
                            <Text style={styles.modalTitle}>
                                Seleccionar Bodega (Stockroom)
                            </Text>
                            <TouchableOpacity
                                onPress={() => setStockroomModalOpen(false)}
                                hitSlop={{
                                    top: 10,
                                    bottom: 10,
                                    left: 10,
                                    right: 10,
                                }}
                            >
                                <Icon
                                    name="close"
                                    size={20}
                                    color={fluent.colors.neutralSecondary}
                                />
                            </TouchableOpacity>
                        </View>
                        <ScrollView style={styles.modalList}>
                            {availableStockrooms.map((stk) => {
                                const isSelected = stk === stockroom;
                                const stg = stagesByStockroom[stk];
                                const stgLabel =
                                    stg === undefined
                                        ? ''
                                        : stg === 0
                                          ? 'Sin iniciar'
                                          : `Fase ${stg}`;
                                return (
                                    <TouchableOpacity
                                        key={stk}
                                        style={[
                                            styles.modalOption,
                                            isSelected &&
                                                styles.modalOptionSelected,
                                        ]}
                                        onPress={() =>
                                            handleSelectStockroom(stk)
                                        }
                                        activeOpacity={0.7}
                                    >
                                        <View
                                            style={styles.modalOptionTextWrap}
                                        >
                                            <Text
                                                style={[
                                                    styles.modalOptionTitle,
                                                    isSelected &&
                                                        styles.modalOptionTitleSelected,
                                                ]}
                                            >
                                                Bodega {stk}
                                            </Text>
                                            {stgLabel !== '' && (
                                                <Text
                                                    style={[
                                                        styles.modalOptionSub,
                                                        stg === 0
                                                            ? styles.modalOptionSubInactive
                                                            : styles.modalOptionSubActive,
                                                    ]}
                                                >
                                                    {stgLabel}
                                                </Text>
                                            )}
                                        </View>
                                        {isSelected && (
                                            <Icon
                                                name="check-circle"
                                                size={20}
                                                color={fluent.colors.primary}
                                            />
                                        )}
                                    </TouchableOpacity>
                                );
                            })}
                        </ScrollView>
                    </View>
                </View>
            </Modal>

            {/* Modal 1: Aviso de Conteo Previo Duplicado (BIN + SKU) */}
            <Modal
                visible={duplicatePrompt !== null}
                transparent
                animationType="fade"
                onRequestClose={() => setDuplicatePrompt(null)}
            >
                <View style={styles.modalBackdrop}>
                    <View style={styles.modalCard}>
                        <View style={styles.modalHeader}>
                            <View style={styles.dupHeaderLeft}>
                                <Icon
                                    name="alert-circle-outline"
                                    size={22}
                                    color="#b45309"
                                />
                                <Text style={styles.modalTitle}>
                                    Conteo Previo Detectado
                                </Text>
                            </View>
                            <TouchableOpacity
                                style={styles.dupCloseBtn}
                                hitSlop={{
                                    top: 8,
                                    bottom: 8,
                                    left: 8,
                                    right: 8,
                                }}
                                onPress={() => setDuplicatePrompt(null)}
                            >
                                <Icon name="close" size={22} color="#b91c1c" />
                            </TouchableOpacity>
                        </View>
                        <Text style={styles.dupBodyText}>
                            El ítem{' '}
                            <Text style={styles.metaBold}>
                                {duplicatePrompt?.item_code}
                            </Text>{' '}
                            ya tiene un conteo previo en la ubicación{' '}
                            <Text style={styles.metaBold}>
                                {duplicatePrompt?.counted_location}
                            </Text>
                            {duplicatePrompt?.stage
                                ? ` (Fase ${duplicatePrompt.stage})`
                                : ''}
                            {duplicatePrompt?.existing_username
                                ? ` registrado por ${duplicatePrompt.existing_username}`
                                : ''}
                            .
                        </Text>
                        <View style={styles.dupPrevBox}>
                            <Text style={styles.dupPrevLabel}>
                                Cantidad digitada anteriormente:
                            </Text>
                            <Text style={styles.dupPrevValue}>
                                {duplicatePrompt?.previous_qty} uds
                            </Text>
                        </View>
                        <Text style={styles.dupQuestionText}>
                            ¿Deseas sumar al conteo anterior o corregir el
                            total?
                        </Text>
                        <View style={styles.dupActionsRow}>
                            <TouchableOpacity
                                style={styles.dupAddBtn}
                                onPress={() => {
                                    if (!duplicatePrompt) return;
                                    const data = duplicatePrompt;
                                    setDuplicatePrompt(null);
                                    setCorrectionMode('add');
                                    setCorrectionQty(
                                        data.attempted_qty !== undefined &&
                                            data.attempted_qty > 0
                                            ? String(data.attempted_qty)
                                            : ''
                                    );
                                    setCorrectionModalData(data);
                                }}
                            >
                                <Text style={styles.dupConfirmBtnText}>
                                    Sumar
                                </Text>
                            </TouchableOpacity>
                            <TouchableOpacity
                                style={styles.dupConfirmBtn}
                                onPress={() => {
                                    if (!duplicatePrompt) return;
                                    const data = duplicatePrompt;
                                    setDuplicatePrompt(null);
                                    setCorrectionMode('overwrite');
                                    setCorrectionQty(
                                        String(
                                            data.attempted_qty ??
                                                data.previous_qty
                                        )
                                    );
                                    setCorrectionModalData(data);
                                }}
                            >
                                <Text style={styles.dupConfirmBtnText}>
                                    Corregir
                                </Text>
                            </TouchableOpacity>
                        </View>
                    </View>
                </View>
            </Modal>

            {/* Modal 2: Sumar o Corregir (Sobrescribir) Cantidad Total */}
            <Modal
                visible={correctionModalData !== null}
                transparent
                animationType="fade"
                onRequestClose={() => setCorrectionModalData(null)}
            >
                <View style={styles.modalBackdrop}>
                    <View style={styles.modalCard}>
                        <View style={styles.modalHeader}>
                            <Text selectable style={styles.modalTitle}>
                                {correctionMode === 'add'
                                    ? 'Sumar al Conteo'
                                    : 'Corregir Conteo'}{' '}
                                — {correctionModalData?.item_code}
                            </Text>
                            <TouchableOpacity
                                style={styles.dupCloseBtn}
                                hitSlop={{
                                    top: 8,
                                    bottom: 8,
                                    left: 8,
                                    right: 8,
                                }}
                                onPress={() => setCorrectionModalData(null)}
                            >
                                <Icon name="close" size={22} color="#b91c1c" />
                            </TouchableOpacity>
                        </View>
                        <Text style={styles.recountModalDesc} numberOfLines={2}>
                            Ubicación: {correctionModalData?.counted_location} •{' '}
                            {correctionModalData?.description || 'N/A'}
                        </Text>
                        <View style={styles.dupPrevBox}>
                            <Text style={styles.dupPrevLabel}>
                                Cantidad anterior:
                            </Text>
                            <Text style={styles.dupPrevValue}>
                                {correctionModalData?.previous_qty} uds
                            </Text>
                        </View>
                        <Text style={styles.label}>
                            {correctionMode === 'add'
                                ? 'CANTIDAD A SUMAR *'
                                : 'NUEVA CANTIDAD TOTAL (SOBRESCRIBIR) *'}
                        </Text>
                        <TextInput
                            style={styles.recountModalInput}
                            value={correctionQty}
                            onChangeText={setCorrectionQty}
                            keyboardType="number-pad"
                            placeholder="0"
                            selectTextOnFocus
                            autoFocus
                            onSubmitEditing={handleConfirmCorrection}
                        />
                        {correctionMode === 'add' && correctionModalData && (
                            <View style={styles.dupSumPreviewBox}>
                                <Text style={styles.dupSumPreviewLabel}>
                                    Nuevo total resultante:
                                </Text>
                                <Text style={styles.dupSumPreviewValue}>
                                    {correctionModalData.previous_qty +
                                        (parseInt(correctionQty, 10) > 0
                                            ? parseInt(correctionQty, 10)
                                            : 0)}{' '}
                                    uds
                                </Text>
                            </View>
                        )}
                        <View style={styles.dupActionsRow}>
                            <TouchableOpacity
                                style={styles.dupCancelBtn}
                                onPress={() => setCorrectionModalData(null)}
                                disabled={isSaving}
                            >
                                <Text style={styles.dupCancelBtnText}>
                                    Cancelar
                                </Text>
                            </TouchableOpacity>
                            <TouchableOpacity
                                style={[
                                    correctionMode === 'add'
                                        ? styles.dupAddBtn
                                        : styles.dupConfirmBtn,
                                    isSaving && styles.saveButtonDisabled,
                                ]}
                                onPress={handleConfirmCorrection}
                                disabled={isSaving}
                            >
                                {isSaving ? (
                                    <ActivityIndicator
                                        size="small"
                                        color="#fff"
                                    />
                                ) : (
                                    <Text style={styles.dupConfirmBtnText}>
                                        {correctionMode === 'add'
                                            ? 'Sumar al Total'
                                            : 'Sobrescribir Total'}
                                    </Text>
                                )}
                            </TouchableOpacity>
                        </View>
                    </View>
                </View>
            </Modal>

            {/* Scanner Camera Modal */}
            <ScannerModal
                visible={scannerOpen}
                onScan={handleScanResult}
                onClose={() => setScannerOpen(false)}
            />
        </KeyboardAvoidingView>
    );
};

const styles = StyleSheet.create({
    container: {
        flex: 1,
        backgroundColor: fluent.colors.pageBg,
    },
    flexOne: { flex: 1 },
    alignEnd: { alignItems: 'flex-end' },
    sessionSpinner: { marginLeft: 6 },
    recountBannerBody: { flex: 1, marginLeft: 8 },
    recountLoader: { padding: 12 },
    historySkuRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
    scrollContent: {
        padding: 10,
        paddingBottom: 24,
    },
    inactiveCard: {
        backgroundColor: fluent.colors.cardBg,
        borderRadius: fluent.radius.sm,
        padding: 24,
        marginTop: 10,
        alignItems: 'center',
        borderWidth: 1,
        borderColor: fluent.colors.neutralQuaternary,
        ...fluent.shadows.card,
    },
    inactiveIconCircle: {
        width: 72,
        height: 72,
        borderRadius: 36,
        backgroundColor: fluent.colors.neutralLighter,
        justifyContent: 'center',
        alignItems: 'center',
        marginBottom: 16,
    },
    inactiveTitle: {
        fontSize: 16,
        fontWeight: '600',
        color: fluent.colors.neutralPrimary,
        marginBottom: 8,
        textAlign: 'center',
    },
    inactiveDesc: {
        fontSize: 13,
        color: fluent.colors.neutralSecondary,
        textAlign: 'center',
        lineHeight: 18,
        marginBottom: 20,
    },
    inactiveActions: {
        width: '100%',
        gap: 10,
    },
    verifyBtn: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 8,
        backgroundColor: fluent.colors.primaryLighterAlt,
        paddingVertical: 12,
        borderRadius: fluent.radius.xs,
        borderWidth: 1,
        borderColor: fluent.colors.primaryLight,
    },
    verifyBtnText: {
        fontSize: 13,
        fontWeight: '600',
        color: fluent.colors.primary,
    },
    backBtn: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 8,
        backgroundColor: fluent.colors.neutralLighter,
        paddingVertical: 12,
        borderRadius: fluent.radius.xs,
        borderWidth: 1,
        borderColor: fluent.colors.neutralQuaternary,
    },
    backBtnText: {
        fontSize: 13,
        fontWeight: '600',
        color: fluent.colors.neutralSecondary,
    },
    stageHeader: {
        backgroundColor: fluent.colors.cardBg,
        borderRadius: fluent.radius.sm,
        paddingHorizontal: 10,
        paddingVertical: 8,
        marginBottom: 8,
        borderWidth: 1,
        borderColor: fluent.colors.neutralQuaternary,
        ...fluent.shadows.card,
    },
    stageTitleRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    stageTitleText: {
        fontSize: 13,
        fontWeight: '700',
        color: fluent.colors.neutralPrimary,
        letterSpacing: 0.2,
        flex: 1,
    },
    stockroomPill: {
        backgroundColor: fluent.colors.primaryLighterAlt,
        borderWidth: 1,
        borderColor: fluent.colors.primaryLight,
        borderRadius: fluent.radius.xs,
        paddingHorizontal: 7,
        paddingVertical: 2,
    },
    stockroomPillText: {
        fontSize: 11,
        fontWeight: '700',
        color: fluent.colors.primaryDarker,
    },
    headerMetaRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        marginTop: 6,
        paddingTop: 5,
        borderTopWidth: 1,
        borderTopColor: fluent.colors.neutralLighter,
        gap: 8,
    },
    cacheStatusInline: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 5,
        flex: 1,
    },
    cacheStatusText: {
        fontSize: 11,
        color: fluent.colors.neutralSecondary,
    },
    cacheSyncLink: {
        fontSize: 11,
        fontWeight: '600',
        color: fluent.colors.primary,
    },
    sessionCompactPill: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
        backgroundColor: '#ecfdf5',
        borderWidth: 1,
        borderColor: '#a7f3d0',
        borderRadius: fluent.radius.xs,
        paddingHorizontal: 7,
        paddingVertical: 2,
    },
    sessionCompactText: {
        fontSize: 11,
        fontWeight: '700',
        color: '#065f46',
    },
    badge: {
        paddingHorizontal: 8,
        paddingVertical: 3,
        borderRadius: fluent.radius.xs,
    },
    badgeStage0: {
        backgroundColor: fluent.colors.neutralLighter,
        borderWidth: 1,
        borderColor: fluent.colors.neutralQuaternary,
    },
    badgeStage1: {
        backgroundColor: fluent.colors.primaryLighterAlt,
        borderWidth: 1,
        borderColor: fluent.colors.primaryLight,
    },
    badgeStage2: {
        backgroundColor: fluent.colors.warningLight,
        borderWidth: 1,
        borderColor: fluent.colors.warningBorder,
    },
    badgeStage3: {
        backgroundColor: fluent.colors.successLight,
        borderWidth: 1,
        borderColor: fluent.colors.successBorder,
    },
    badgeStage4: {
        backgroundColor: '#eff6fc',
        borderWidth: 1,
        borderColor: '#c7e0f4',
    },
    badgeText: { fontSize: 10, fontWeight: '600' },
    badgeTextStage0: { color: fluent.colors.neutralSecondary },
    badgeTextStage1: { color: fluent.colors.primaryDarker },
    badgeTextStage2: { color: fluent.colors.warningText },
    badgeTextStage3: { color: fluent.colors.success },
    badgeTextStage4: { color: '#0078d4' },
    stage4HistoryBox: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: 8,
        backgroundColor: '#eff6fc',
        borderWidth: 1,
        borderColor: '#c7e0f4',
        borderRadius: fluent.radius.xs,
        paddingHorizontal: 8,
        paddingVertical: 4,
        marginTop: 4,
        marginBottom: 4,
    },
    stage4HistoryBold: {
        fontSize: 11,
        fontWeight: '700',
        color: '#201f1e',
    },
    stage4HistoryText: {
        fontSize: 11,
        color: '#605e5c',
    },
    recountBanner: {
        backgroundColor: fluent.colors.warningLight,
        borderWidth: 1,
        borderColor: fluent.colors.warningBorder,
        borderRadius: fluent.radius.sm,
        padding: 12,
        flexDirection: 'row',
        alignItems: 'center',
        marginBottom: 12,
    },
    recountBannerTitle: {
        fontSize: 13,
        fontWeight: '600',
        color: fluent.colors.neutralPrimary,
    },
    recountBannerSub: {
        fontSize: 11,
        color: fluent.colors.warningText,
    },
    recountListContainer: {
        backgroundColor: fluent.colors.cardBg,
        borderRadius: fluent.radius.sm,
        borderWidth: 1,
        borderColor: fluent.colors.warningBorder,
        padding: 8,
        marginBottom: 12,
    },
    emptyRecountText: {
        fontSize: 12,
        color: fluent.colors.warningText,
        textAlign: 'center',
        padding: 10,
    },
    recountRow: {
        flexDirection: 'row',
        alignItems: 'center',
        paddingVertical: 8,
        paddingHorizontal: 10,
        borderBottomWidth: 1,
        borderBottomColor: fluent.colors.neutralLight,
    },
    recountSku: {
        fontSize: 17,
        fontWeight: '800',
        color: fluent.colors.primaryDarker,
    },
    recountDesc: {
        fontSize: 14,
        lineHeight: 19,
        fontWeight: '500',
        color: fluent.colors.neutralPrimary,
        marginTop: 2,
    },
    recountBinBadge: {
        backgroundColor: fluent.colors.warningLight,
        borderWidth: 1,
        borderColor: fluent.colors.warningBorder,
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderRadius: fluent.radius.xs,
    },
    recountBinText: {
        fontSize: 11,
        fontWeight: '600',
        color: fluent.colors.warningText,
    },
    card: {
        backgroundColor: fluent.colors.cardBg,
        borderRadius: fluent.radius.sm,
        padding: 16,
        borderWidth: 1,
        borderColor: fluent.colors.neutralLight,
        ...fluent.shadows.card,
    },
    inputGroup: {
        marginBottom: 14,
    },
    label: {
        fontSize: 12,
        fontWeight: '600',
        color: fluent.colors.neutralPrimary,
        marginBottom: 6,
        letterSpacing: 0.2,
    },
    inputRow: {
        flexDirection: 'row',
        gap: 8,
    },
    inputBin: {
        flex: 1,
        backgroundColor: fluent.colors.white,
        borderWidth: 1,
        borderColor: fluent.borders.color,
        borderRadius: fluent.radius.xs,
        paddingHorizontal: 12,
        paddingVertical: 9,
        fontSize: 15,
        fontWeight: '600',
        color: fluent.colors.neutralPrimary,
    },
    inputSku: {
        flex: 1,
        backgroundColor: fluent.colors.white,
        borderWidth: 1,
        borderColor: fluent.borders.color,
        borderRadius: fluent.radius.xs,
        paddingHorizontal: 12,
        paddingVertical: 9,
        fontSize: 15,
        fontWeight: '600',
        color: fluent.colors.neutralPrimary,
    },
    scanIconButton: {
        padding: 9,
        backgroundColor: fluent.colors.neutralLighter,
        borderRadius: fluent.radius.xs,
        borderWidth: 1,
        borderColor: fluent.borders.color,
        alignItems: 'center',
        justifyContent: 'center',
    },
    searchBtn: {
        backgroundColor: fluent.colors.primary,
        paddingHorizontal: 14,
        justifyContent: 'center',
        alignItems: 'center',
        borderRadius: fluent.radius.xs,
    },
    itemInfoCard: {
        backgroundColor: fluent.colors.infoLight,
        borderWidth: 1,
        borderColor: fluent.colors.infoBorder,
        borderRadius: fluent.radius.sm,
        padding: 12,
        marginBottom: 14,
    },
    itemInfoRow: {
        flexDirection: 'row',
        justifyContent: 'space-between',
        alignItems: 'center',
        marginBottom: 4,
    },
    itemInfoCode: {
        fontSize: 19,
        fontWeight: '800',
        color: fluent.colors.primaryDarker,
        flexShrink: 1,
        marginRight: 8,
    },
    itemTag: {
        paddingHorizontal: 6,
        paddingVertical: 2,
        borderRadius: fluent.radius.xs,
    },
    tagMaster: { backgroundColor: fluent.colors.successLight },
    tagFound: { backgroundColor: fluent.colors.warningLight },
    tagText: {
        fontSize: 9,
        fontWeight: 'bold',
        color: fluent.colors.success,
    },
    itemInfoDesc: {
        fontSize: 16,
        lineHeight: 22,
        color: fluent.colors.neutralPrimary,
        fontWeight: '600',
        marginBottom: 8,
    },
    itemUnitRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        marginBottom: 8,
    },
    itemUnitLabel: {
        fontSize: 13,
        fontWeight: '600',
        color: fluent.colors.neutralSecondary,
    },
    itemUnitBadge: {
        backgroundColor: fluent.colors.primaryLight,
        paddingHorizontal: 8,
        paddingVertical: 2,
        borderRadius: fluent.radius.xs,
    },
    itemUnitBadgeAlert: {
        backgroundColor: fluent.colors.error,
    },
    itemUnitValue: {
        fontSize: 14,
        fontWeight: '800',
        color: fluent.colors.primaryDarker,
    },
    itemUnitValueAlert: {
        color: fluent.colors.white,
    },
    itemMetaRow: {
        flexDirection: 'row',
        justifyContent: 'space-between',
        borderTopWidth: 1,
        borderTopColor: fluent.colors.primaryLight,
        paddingTop: 6,
    },
    itemMetaText: {
        fontSize: 11,
        color: fluent.colors.primaryDark,
    },
    metaBold: {
        fontWeight: 'bold',
    },
    qtyContainer: {
        gap: 10,
    },
    inputQty: {
        backgroundColor: fluent.colors.white,
        borderWidth: 2,
        borderColor: fluent.colors.primary,
        borderRadius: fluent.radius.xs,
        paddingHorizontal: 16,
        paddingVertical: 10,
        fontSize: 22,
        fontWeight: 'bold',
        color: fluent.colors.neutralPrimary,
        textAlign: 'center',
    },
    saveButton: {
        backgroundColor: fluent.colors.primary,
        paddingVertical: 13,
        borderRadius: fluent.radius.xs,
        flexDirection: 'row',
        justifyContent: 'center',
        alignItems: 'center',
        gap: 8,
        marginTop: 6,
        ...fluent.shadows.card,
    },
    saveButtonDisabled: {
        backgroundColor: fluent.colors.neutralTertiaryAlt,
    },
    saveButtonText: {
        fontSize: 14,
        fontWeight: '600',
        color: fluent.colors.white,
        letterSpacing: 0.3,
    },
    historyCard: {
        backgroundColor: fluent.colors.cardBg,
        borderRadius: fluent.radius.sm,
        padding: 14,
        marginTop: 14,
        borderWidth: 1,
        borderColor: fluent.colors.neutralLight,
        ...fluent.shadows.card,
    },
    historyTitle: {
        fontSize: 12,
        fontWeight: '600',
        color: fluent.colors.neutralSecondary,
        marginBottom: 10,
        textTransform: 'uppercase',
        letterSpacing: 0.5,
    },
    historyRow: {
        flexDirection: 'row',
        justifyContent: 'space-between',
        alignItems: 'center',
        paddingVertical: 8,
        borderBottomWidth: 1,
        borderBottomColor: fluent.colors.neutralLight,
    },
    historySku: {
        fontSize: 13,
        fontWeight: '600',
        color: fluent.colors.neutralPrimary,
    },
    historyLocationBadge: {
        backgroundColor: fluent.colors.primaryLighter,
        paddingHorizontal: 6,
        paddingVertical: 2,
        borderRadius: fluent.radius.xs,
    },
    historyLocationText: {
        fontSize: 10,
        fontWeight: '600',
        color: fluent.colors.primaryDark,
    },
    offlineBadge: {
        backgroundColor: fluent.colors.warningLight,
        borderWidth: 1,
        borderColor: fluent.colors.warningBorder,
        paddingHorizontal: 5,
        paddingVertical: 1,
        borderRadius: fluent.radius.xs,
    },
    offlineBadgeText: {
        fontSize: 9,
        fontWeight: '700',
        color: fluent.colors.warningText,
    },
    historyDesc: {
        fontSize: 11,
        color: fluent.colors.neutralSecondary,
        marginTop: 2,
    },
    historyQty: {
        fontSize: 14,
        fontWeight: '700',
        color: fluent.colors.primary,
    },
    historyTime: {
        fontSize: 10,
        color: fluent.colors.neutralTertiary,
    },
    sessionActiveBadgeRow: {
        flexDirection: 'row',
        alignItems: 'center',
        backgroundColor: fluent.colors.successLight,
        borderWidth: 1,
        borderColor: fluent.colors.successLight,
        borderRadius: fluent.radius.xs,
        paddingHorizontal: 10,
        paddingVertical: 5,
        marginTop: 8,
        alignSelf: 'flex-start',
    },
    sessionStatusDot: {
        width: 8,
        height: 8,
        borderRadius: 4,
        backgroundColor: fluent.colors.success,
        marginRight: 6,
    },
    sessionActiveText: {
        fontSize: 12,
        fontWeight: '600',
        color: fluent.colors.success,
    },
    sessionClosePill: {
        flexDirection: 'row',
        alignItems: 'center',
        backgroundColor: '#d1fae5',
        borderWidth: 1,
        borderColor: '#a7f3d0',
        borderRadius: 4,
        paddingHorizontal: 5,
        paddingVertical: 2,
        marginLeft: 8,
    },
    sessionClosePillText: {
        fontSize: 10,
        fontWeight: '700',
        color: '#065f46',
        marginLeft: 2,
    },
    sessionWarningRow: {
        flexDirection: 'row',
        alignItems: 'center',
        backgroundColor: fluent.colors.warningLight,
        borderWidth: 1,
        borderColor: fluent.colors.warningBorder,
        borderRadius: fluent.radius.xs,
        paddingHorizontal: 10,
        paddingVertical: 5,
        marginTop: 8,
        justifyContent: 'space-between',
    },
    sessionWarningText: {
        fontSize: 12,
        fontWeight: '600',
        color: fluent.colors.warningText,
        marginLeft: 4,
        flex: 1,
    },
    startSessionSmallBtn: {
        backgroundColor: fluent.colors.primary,
        paddingHorizontal: 10,
        paddingVertical: 4,
        borderRadius: fluent.radius.xs,
        marginLeft: 8,
    },
    startSessionSmallBtnText: {
        fontSize: 11,
        fontWeight: '600',
        color: fluent.colors.white,
    },
    stockroomSelectorBtn: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        marginTop: 10,
        paddingHorizontal: 10,
        paddingVertical: 8,
        borderRadius: fluent.radius.xs,
        backgroundColor: fluent.colors.neutralLighter,
        borderWidth: 1,
        borderColor: fluent.colors.neutralQuaternary,
    },
    stockroomSelectorLeft: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    stockroomSelectorLabel: {
        fontSize: 11,
        fontWeight: '600',
        color: fluent.colors.neutralSecondary,
    },
    stockroomSelectorValue: {
        fontSize: 13,
        fontWeight: '700',
        color: fluent.colors.neutralPrimary,
    },
    stockroomSelectorRight: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 2,
    },
    stockroomChangeText: {
        fontSize: 12,
        fontWeight: '600',
        color: fluent.colors.primary,
    },
    modalBackdrop: {
        flex: 1,
        backgroundColor: 'rgba(0, 0, 0, 0.45)',
        justifyContent: 'center',
        alignItems: 'center',
        padding: 20,
    },
    modalCard: {
        width: '100%',
        maxWidth: 380,
        maxHeight: '70%',
        backgroundColor: fluent.colors.cardBg,
        borderRadius: fluent.radius.sm,
        borderWidth: 1,
        borderColor: fluent.colors.neutralQuaternary,
        padding: 16,
        ...fluent.shadows.card,
    },
    modalHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingBottom: 12,
        borderBottomWidth: 1,
        borderBottomColor: fluent.colors.neutralQuaternary,
        marginBottom: 8,
    },
    modalTitle: {
        fontSize: 15,
        fontWeight: '600',
        color: fluent.colors.neutralPrimary,
    },
    modalList: {
        maxHeight: 320,
    },
    modalOption: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingVertical: 11,
        paddingHorizontal: 12,
        borderRadius: fluent.radius.xs,
        marginBottom: 6,
        borderWidth: 1,
        borderColor: fluent.colors.neutralQuaternary,
        backgroundColor: fluent.colors.white,
    },
    modalOptionSelected: {
        borderColor: fluent.colors.primary,
        backgroundColor: fluent.colors.primaryLighterAlt,
    },
    modalOptionTextWrap: {
        flex: 1,
        gap: 2,
    },
    modalOptionTitle: {
        fontSize: 14,
        fontWeight: '600',
        color: fluent.colors.neutralPrimary,
    },
    modalOptionTitleSelected: {
        color: fluent.colors.primary,
    },
    modalOptionSub: {
        fontSize: 11,
        fontWeight: '500',
    },
    modalOptionSubActive: {
        color: '#065f46',
    },
    modalOptionSubInactive: {
        color: fluent.colors.neutralSecondary,
    },
    stockroomGateCard: {
        backgroundColor: fluent.colors.cardBg,
        borderRadius: fluent.radius.sm,
        borderWidth: 1,
        borderColor: fluent.colors.neutralQuaternary,
        padding: 16,
        ...fluent.shadows.card,
    },
    stockroomGateHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 12,
        marginBottom: 14,
    },
    stockroomGateIconWrap: {
        width: 44,
        height: 44,
        borderRadius: 22,
        backgroundColor: fluent.colors.primaryLighterAlt,
        alignItems: 'center',
        justifyContent: 'center',
    },
    stockroomGateTitle: {
        fontSize: 15,
        fontWeight: '700',
        color: fluent.colors.neutralPrimary,
    },
    stockroomGateSubtitle: {
        fontSize: 12,
        color: fluent.colors.neutralSecondary,
        marginTop: 2,
    },
    stockroomFilterBox: {
        flexDirection: 'row',
        alignItems: 'center',
        backgroundColor: fluent.colors.white,
        borderWidth: 1,
        borderColor: fluent.colors.neutralQuaternary,
        borderRadius: fluent.radius.xs,
        paddingHorizontal: 10,
        height: 42,
        gap: 8,
    },
    stockroomFilterInput: {
        flex: 1,
        fontSize: 14,
        color: fluent.colors.neutralPrimary,
        paddingVertical: 0,
    },
    stockroomGateToolbar: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        marginTop: 10,
        marginBottom: 10,
    },
    stockroomGateCount: {
        fontSize: 12,
        fontWeight: '600',
        color: fluent.colors.neutralSecondary,
    },
    stockroomRefreshBtn: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
        paddingVertical: 4,
        paddingHorizontal: 8,
    },
    stockroomRefreshText: {
        fontSize: 12,
        fontWeight: '600',
        color: fluent.colors.primary,
    },
    stockroomGateList: {
        gap: 2,
    },
    stockroomOptionRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
    },
    lastUsedBadge: {
        backgroundColor: fluent.colors.primaryLighter,
        paddingHorizontal: 6,
        paddingVertical: 2,
        borderRadius: 4,
    },
    lastUsedBadgeText: {
        fontSize: 10,
        fontWeight: '700',
        color: fluent.colors.primary,
    },
    stockroomEmptyBox: {
        alignItems: 'center',
        justifyContent: 'center',
        paddingVertical: 28,
        gap: 8,
    },
    stockroomEmptyText: {
        fontSize: 13,
        color: fluent.colors.neutralSecondary,
    },
    startSessionIconCircle: {
        width: 76,
        height: 76,
        borderRadius: 38,
        backgroundColor: fluent.colors.primaryLighterAlt,
        alignItems: 'center',
        justifyContent: 'center',
        marginBottom: 14,
    },
    startSessionMainBtn: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 8,
        backgroundColor: fluent.colors.primary,
        paddingVertical: 12,
        paddingHorizontal: 18,
        borderRadius: fluent.radius.xs,
    },
    startSessionMainBtnText: {
        fontSize: 13,
        fontWeight: '700',
        color: fluent.colors.white,
    },
    recountScreenCard: {
        flex: 1,
        marginHorizontal: 10,
        marginBottom: 10,
        backgroundColor: fluent.colors.cardBg,
        borderRadius: fluent.radius.sm,
        borderWidth: 1,
        borderColor: fluent.colors.neutralQuaternary,
        padding: 12,
        ...fluent.shadows.card,
    },
    headerWrapper: {
        paddingHorizontal: 10,
        paddingTop: 10,
    },
    recountScreenHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        marginBottom: 10,
    },
    recountScreenTitle: {
        fontSize: 14,
        fontWeight: '700',
        color: fluent.colors.neutralPrimary,
    },
    recountScreenSub: {
        fontSize: 11,
        color: fluent.colors.neutralSecondary,
        marginTop: 2,
    },
    recountRefreshBtn: {
        padding: 6,
    },
    recountSearchRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        marginBottom: 8,
    },
    recountSearchBox: {
        flex: 1,
        flexDirection: 'row',
        alignItems: 'center',
        backgroundColor: fluent.colors.white,
        borderWidth: 1,
        borderColor: fluent.colors.neutralQuaternary,
        borderRadius: fluent.radius.xs,
        paddingHorizontal: 10,
        height: 42,
        gap: 6,
    },
    recountScanBtn: {
        width: 48,
        height: 42,
        borderRadius: fluent.radius.xs,
        borderWidth: 1,
        borderColor: fluent.colors.primaryLight,
        backgroundColor: fluent.colors.primaryLighterAlt,
        alignItems: 'center',
        justifyContent: 'center',
    },
    recountSearchInput: {
        flex: 1,
        fontSize: 13,
        color: fluent.colors.neutralPrimary,
        paddingVertical: 0,
    },
    recountTabsRow: {
        flexDirection: 'row',
        gap: 8,
        marginBottom: 10,
    },
    recountTabBtn: {
        paddingHorizontal: 12,
        paddingVertical: 6,
        borderRadius: fluent.radius.xs,
        borderWidth: 1,
        borderColor: fluent.colors.neutralQuaternary,
        backgroundColor: fluent.colors.white,
    },
    recountTabBtnActive: {
        backgroundColor: fluent.colors.primary,
        borderColor: fluent.colors.primary,
    },
    recountTabText: {
        fontSize: 12,
        fontWeight: '600',
        color: fluent.colors.neutralPrimary,
    },
    recountTabTextActive: {
        color: fluent.colors.white,
    },
    recountFlatList: {
        flex: 1,
    },
    recountTableRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingVertical: 9,
        paddingHorizontal: 4,
        borderBottomWidth: 1,
        borderBottomColor: fluent.colors.neutralLighter,
        gap: 8,
    },
    recountTopLine: {
        flexDirection: 'row',
        alignItems: 'center',
        flexWrap: 'wrap',
        gap: 6,
        marginBottom: 2,
    },
    recountStatusBadge: {
        paddingHorizontal: 6,
        paddingVertical: 2,
        borderRadius: 4,
    },
    recountStatusPending: {
        backgroundColor: '#fef3c7',
    },
    recountStatusDone: {
        backgroundColor: '#dcfce7',
    },
    recountStatusText: {
        fontSize: 9,
        fontWeight: '700',
    },
    recountStatusTextPending: {
        color: '#92400e',
    },
    recountStatusTextDone: {
        color: '#166534',
    },
    recountActionBtn: {
        backgroundColor: fluent.colors.primary,
        paddingHorizontal: 10,
        paddingVertical: 7,
        borderRadius: fluent.radius.xs,
    },
    recountActionBtnText: {
        fontSize: 11,
        fontWeight: '700',
        color: fluent.colors.white,
    },
    recountModalCode: {
        fontSize: 19,
        fontWeight: '800',
        color: fluent.colors.primaryDarker,
    },
    recountModalDesc: {
        fontSize: 16,
        lineHeight: 22,
        fontWeight: '600',
        color: fluent.colors.neutralPrimary,
        marginBottom: 8,
    },
    recountModalInput: {
        borderWidth: 1,
        borderColor: fluent.colors.neutralQuaternary,
        borderRadius: fluent.radius.xs,
        paddingHorizontal: 10,
        height: 42,
        fontSize: 14,
        color: fluent.colors.neutralPrimary,
        backgroundColor: fluent.colors.white,
        marginBottom: 12,
    },
    dupHeaderLeft: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
    },
    dupBodyText: {
        fontSize: 13,
        color: fluent.colors.neutralPrimary,
        lineHeight: 19,
        marginBottom: 10,
    },
    dupPrevBox: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        backgroundColor: '#fef3c7',
        borderWidth: 1,
        borderColor: '#fcd34d',
        borderRadius: fluent.radius.xs,
        paddingHorizontal: 12,
        paddingVertical: 8,
        marginBottom: 12,
    },
    dupPrevLabel: {
        fontSize: 12,
        color: '#92400e',
        fontWeight: '600',
    },
    dupPrevValue: {
        fontSize: 14,
        color: '#78350f',
        fontWeight: '700',
    },
    dupQuestionText: {
        fontSize: 13,
        color: fluent.colors.neutralSecondary,
        marginBottom: 14,
    },
    dupActionsRow: {
        flexDirection: 'row',
        gap: 10,
    },
    dupCancelBtn: {
        flex: 1,
        paddingVertical: 11,
        borderRadius: fluent.radius.xs,
        borderWidth: 1,
        borderColor: fluent.colors.neutralQuaternary,
        backgroundColor: fluent.colors.neutralLighter,
        alignItems: 'center',
        justifyContent: 'center',
    },
    dupCancelBtnText: {
        fontSize: 13,
        fontWeight: '600',
        color: fluent.colors.neutralSecondary,
    },
    dupCloseBtn: {
        width: 34,
        height: 34,
        borderRadius: 17,
        backgroundColor: '#fee2e2',
        borderWidth: 1,
        borderColor: '#fca5a5',
        alignItems: 'center',
        justifyContent: 'center',
    },
    dupAddBtn: {
        flex: 1,
        paddingVertical: 11,
        borderRadius: fluent.radius.xs,
        backgroundColor: '#15803d',
        alignItems: 'center',
        justifyContent: 'center',
    },
    dupSumPreviewBox: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        backgroundColor: '#f0fdf4',
        borderWidth: 1,
        borderColor: '#bbf7d0',
        borderRadius: fluent.radius.xs,
        paddingHorizontal: 12,
        paddingVertical: 8,
        marginBottom: 12,
    },
    dupSumPreviewLabel: {
        fontSize: 12,
        fontWeight: '600',
        color: '#166534',
    },
    dupSumPreviewValue: {
        fontSize: 15,
        fontWeight: '700',
        color: '#15803d',
    },
    dupConfirmBtn: {
        flex: 1,
        paddingVertical: 11,
        borderRadius: fluent.radius.xs,
        backgroundColor: fluent.colors.primary,
        alignItems: 'center',
        justifyContent: 'center',
    },
    dupConfirmBtnText: {
        fontSize: 13,
        fontWeight: '700',
        color: fluent.colors.white,
    },
    modalOverlay: {
        flex: 1,
        backgroundColor: 'rgba(0, 0, 0, 0.55)',
        justifyContent: 'center',
        padding: 16,
    },
    locationModalCard: {
        backgroundColor: fluent.colors.white,
        borderRadius: fluent.radius.md,
        padding: 16,
        maxHeight: '90%',
        borderWidth: 1,
        borderColor: fluent.colors.neutralQuaternary,
    },
    locationModalHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingBottom: 12,
        marginBottom: 12,
        borderBottomWidth: 1,
        borderBottomColor: fluent.colors.neutralLight,
    },
    locationModalBadge: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        backgroundColor: '#eff6ff',
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: fluent.radius.xs,
        borderWidth: 1,
        borderColor: '#bfdbfe',
    },
    locationModalTitle: {
        fontSize: 14,
        fontWeight: '700',
        color: fluent.colors.primary,
    },
    modalCloseIconBtn: {
        padding: 4,
    },
    closeLocationBtn: {
        marginTop: 10,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 8,
        paddingVertical: 13,
        borderRadius: fluent.radius.xs,
        backgroundColor: '#fef2f2',
        borderWidth: 1,
        borderColor: '#fecaca',
    },
    closeLocationBtnText: {
        fontSize: 13,
        fontWeight: '700',
        color: '#b91c1c',
    },
});

export default W2WCount;
