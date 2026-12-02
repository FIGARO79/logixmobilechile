import React, { useState, useRef, useEffect, useCallback } from 'react';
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
    Vibration,
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import NetInfo from '@react-native-community/netinfo';
import { isAxiosError } from 'axios';
import Icon from 'react-native-vector-icons/MaterialCommunityIcons';
import client from '../api/client';
import ScannerModal from './ScannerModal';
import useDataWedge from '../hooks/useDataWedge';
import fluent from '../theme/fluent';
import { queueRequest, processQueue } from '../utils/syncManager';
import eventEmitter, { EVENTS } from '../utils/events';

const MANUAL_ITEMS_CACHE_KEY = 'manual_count_items_cache';
const MANUAL_RECENT_CACHE_KEY = 'manual_count_recent_cache';

interface AuditItemData {
    item_code: string;
    description: string;
    system_qty: number;
    system_bin?: string;
    abc_code?: string;
    offline?: boolean;
}

interface RecentAuditRecord {
    id: string | number;
    item_code: string;
    bin_location: string;
    physical_qty: number;
    executed_date: string;
    offline?: boolean;
}

interface ManualSavePayload {
    item_code: string;
    item_description: string;
    bin_location: string;
    system_qty: number;
    physical_qty: number;
    abc_code?: string;
    executed_date: string;
}

const ManualCount: React.FC = () => {
    const [binLocation, setBinLocation] = useState('');
    const [itemCode, setItemCode] = useState('');
    const [itemData, setItemData] = useState<AuditItemData | null>(null);
    const [physicalQty, setPhysicalQty] = useState('');
    const [loading, setLoading] = useState(false);
    const [isSaving, setIsSaving] = useState(false);
    const [recentAudits, setRecentAudits] = useState<RecentAuditRecord[]>([]);
    const [scannerOpen, setScannerOpen] = useState(false);
    const [scanTarget, setScanTarget] = useState<'bin' | 'item' | null>(null);
    const [isConnected, setIsConnected] = useState(true);

    const isConnectedRef = useRef(true);
    const itemsCacheRef = useRef<Record<string, AuditItemData>>({});
    const binRef = useRef<TextInput | null>(null);
    const itemRef = useRef<TextInput | null>(null);
    const qtyRef = useRef<TextInput | null>(null);

    const persistRecentCache = useCallback((records: RecentAuditRecord[]) => {
        AsyncStorage.setItem(
            MANUAL_RECENT_CACHE_KEY,
            JSON.stringify(records.slice(0, 20))
        ).catch(() => {});
    }, []);

    const cacheAuditItem = useCallback((item: AuditItemData) => {
        const key = item.item_code.trim().toUpperCase();
        if (!key) return;
        const nextMap = { ...itemsCacheRef.current, [key]: item };
        itemsCacheRef.current = nextMap;
        AsyncStorage.setItem(
            MANUAL_ITEMS_CACHE_KEY,
            JSON.stringify(nextMap)
        ).catch(() => {});
    }, []);

    const loadLocalCaches = useCallback(async () => {
        try {
            const [itemsStr, recentStr] = await Promise.all([
                AsyncStorage.getItem(MANUAL_ITEMS_CACHE_KEY),
                AsyncStorage.getItem(MANUAL_RECENT_CACHE_KEY),
            ]);
            const mergedItems: Record<string, AuditItemData> = {};

            // Aprovechar también el catálogo maestro cacheado de W2W si existe
            try {
                const chunksCountStr = await AsyncStorage.getItem(
                    'w2w_items_master_01_chunks'
                );
                const chunksCount = chunksCountStr
                    ? parseInt(chunksCountStr, 10)
                    : 0;
                if (chunksCount > 0) {
                    const keys = Array.from(
                        { length: chunksCount },
                        (_, idx) => `w2w_items_master_01_chunk_${idx}`
                    );
                    const pairs = await AsyncStorage.multiGet(keys);
                    pairs.forEach(([, raw]) => {
                        if (!raw) return;
                        const entries = JSON.parse(raw) as Array<
                            [
                                string,
                                {
                                    item_code: string;
                                    description?: string;
                                    bin_location?: string;
                                    system_qty?: number;
                                },
                            ]
                        >;
                        entries.forEach(([k, v]) => {
                            const code = String(v?.item_code || k)
                                .trim()
                                .toUpperCase();
                            if (!code) return;
                            mergedItems[code] = {
                                item_code: code,
                                description: v?.description || 'N/A',
                                system_qty: Number(v?.system_qty ?? 0),
                                system_bin: v?.bin_location,
                            };
                        });
                    });
                }
            } catch {
                // Ignorar si no existe caché W2W
            }

            if (itemsStr) {
                const parsed = JSON.parse(itemsStr) as Record<
                    string,
                    AuditItemData
                >;
                Object.assign(mergedItems, parsed);
            }
            itemsCacheRef.current = mergedItems;

            if (recentStr) {
                const parsedRecent = JSON.parse(
                    recentStr
                ) as RecentAuditRecord[];
                if (Array.isArray(parsedRecent) && parsedRecent.length > 0) {
                    setRecentAudits((prev) =>
                        prev.length > 0 ? prev : parsedRecent
                    );
                }
            }
        } catch {
            // Ignorar errores de lectura de caché local
        }
    }, []);

    const fetchRecentAudits = useCallback(async () => {
        if (!isConnectedRef.current) return;
        try {
            const res = await client.get<RecentAuditRecord[]>(
                '/api/express_audit/recordings'
            );
            if (Array.isArray(res.data)) {
                const serverRecords = res.data.slice(0, 10);
                setRecentAudits((prev) => {
                    const pendingLocal = prev.filter((r) => r.offline);
                    const merged = [...pendingLocal, ...serverRecords].slice(
                        0,
                        15
                    );
                    persistRecentCache(merged);
                    return merged;
                });
            }
        } catch (e) {
            console.warn(
                '[ManualCount] Error obteniendo registros recientes:',
                e
            );
        }
    }, [persistRecentCache]);

    useEffect(() => {
        loadLocalCaches().then(() => {
            fetchRecentAudits();
        });

        const unsubscribeNet = NetInfo.addEventListener((state) => {
            const nowConnected = Boolean(state.isConnected);
            const wasOffline = !isConnectedRef.current;
            isConnectedRef.current = nowConnected;
            setIsConnected(nowConnected);
            if (wasOffline && nowConnected) {
                processQueue().finally(() => {
                    fetchRecentAudits();
                });
            }
        });

        const handleSyncCompleted = () => {
            setRecentAudits((prev) => {
                const withoutOffline = prev.filter((r) => !r.offline);
                persistRecentCache(withoutOffline);
                return withoutOffline;
            });
            fetchRecentAudits();
        };
        eventEmitter.on(EVENTS.SYNC_COMPLETED, handleSyncCompleted);

        return () => {
            unsubscribeNet();
            eventEmitter.off(EVENTS.SYNC_COMPLETED, handleSyncCompleted);
        };
    }, [loadLocalCaches, fetchRecentAudits, persistRecentCache]);

    const resolveOfflineItem = (code: string) => {
        const cached = itemsCacheRef.current[code];
        if (cached) {
            setItemData(cached);
            setItemCode(cached.item_code);
            Vibration.vibrate(70);
            setTimeout(() => qtyRef.current?.focus(), 150);
            return;
        }
        setItemData({
            item_code: code,
            description: 'SIN RED (VERIFICAR AL SINCRONIZAR)',
            system_qty: 0,
            offline: true,
        });
        setItemCode(code);
        Vibration.vibrate(70);
        setTimeout(() => qtyRef.current?.focus(), 150);
    };

    const handleSearchItem = async (codeToSearch?: string) => {
        const code = (codeToSearch || itemCode || '').trim().toUpperCase();
        if (!code) return;

        if (!isConnectedRef.current) {
            resolveOfflineItem(code);
            return;
        }

        setLoading(true);
        try {
            const res = await client.get<AuditItemData>(
                `/api/express_audit/find/${encodeURIComponent(code)}`
            );
            if (res.data) {
                const resolved: AuditItemData = {
                    item_code: res.data.item_code,
                    description: res.data.description,
                    system_qty: res.data.system_qty,
                    system_bin: res.data.system_bin,
                    abc_code: res.data.abc_code,
                };
                setItemData(resolved);
                setItemCode(resolved.item_code);
                cacheAuditItem(resolved);
                Vibration.vibrate(70);
                setTimeout(() => qtyRef.current?.focus(), 150);
            }
        } catch (e) {
            const isNetworkDrop =
                !isConnectedRef.current || (isAxiosError(e) && !e.response);
            if (isNetworkDrop) {
                resolveOfflineItem(code);
                return;
            }
            console.error(e);
            Vibration.vibrate([0, 150, 100, 150]);
            Alert.alert('No Encontrado', 'El ítem no existe en el maestro');
            setItemData(null);
        } finally {
            setLoading(false);
        }
    };

    const resetForm = () => {
        setItemCode('');
        setItemData(null);
        setPhysicalQty('');
        setTimeout(() => itemRef.current?.focus(), 150);
    };

    const resetAll = () => {
        setBinLocation('');
        resetForm();
        setTimeout(() => binRef.current?.focus(), 150);
    };

    const addLocalOfflineRecord = (payload: ManualSavePayload) => {
        const localRecord: RecentAuditRecord = {
            id: `offline_${Date.now()}`,
            item_code: payload.item_code,
            bin_location: payload.bin_location,
            physical_qty: payload.physical_qty,
            executed_date: payload.executed_date,
            offline: true,
        };
        setRecentAudits((prev) => {
            const next = [localRecord, ...prev].slice(0, 15);
            persistRecentCache(next);
            return next;
        });
    };

    const handleSave = async () => {
        const qtyNum = parseInt(physicalQty, 10);
        if (!binLocation.trim() || !itemCode.trim() || !itemData) {
            Alert.alert('Error', 'Complete todos los campos antes de guardar');
            return;
        }
        if (isNaN(qtyNum) || qtyNum < 0) {
            Alert.alert('Error', 'Ingrese una cantidad entera válida (>= 0)');
            return;
        }

        const payload: ManualSavePayload = {
            item_code: itemData.item_code,
            item_description: itemData.description,
            bin_location: binLocation.trim().toUpperCase(),
            system_qty: itemData.system_qty,
            physical_qty: qtyNum,
            abc_code: itemData.abc_code,
            executed_date: new Date().toISOString(),
        };

        setIsSaving(true);
        try {
            if (!isConnectedRef.current) {
                await queueRequest('/api/express_audit/save', 'post', payload);
                eventEmitter.emit(EVENTS.SYNC_NEEDED);
                addLocalOfflineRecord(payload);
                Alert.alert(
                    'Guardado Offline',
                    'Sin conexión. El registro quedó en cola y se enviará automáticamente al recuperar la red.'
                );
                resetForm();
                return;
            }

            await client.post('/api/express_audit/save', payload);

            Alert.alert('Éxito', 'Registro de auditoría guardado correctamente');
            resetForm();
            fetchRecentAudits();
        } catch (e) {
            const isNetworkDrop =
                !isConnectedRef.current || (isAxiosError(e) && !e.response);
            if (isNetworkDrop) {
                // client.ts ya encoló la petición fallida sin respuesta del servidor
                addLocalOfflineRecord(payload);
                Alert.alert(
                    'Guardado Offline',
                    'Se perdió la conexión. El registro quedó en cola y se enviará automáticamente al recuperar la red.'
                );
                resetForm();
                return;
            }
            console.error(e);
            Alert.alert('Error', 'No se pudo guardar la auditoría');
        } finally {
            setIsSaving(false);
        }
    };

    const handleScan = (code: string) => {
        setScannerOpen(false);
        const text = code.trim().toUpperCase();

        if (scanTarget === 'bin') {
            setBinLocation(text);
            Vibration.vibrate(70);
            setTimeout(() => itemRef.current?.focus(), 150);
        } else {
            setItemCode(text);
            handleSearchItem(text);
        }
        setScanTarget(null);
    };

    useDataWedge((code) => handleScan(code));

    const isBinMatch =
        Boolean(itemData && binLocation) &&
        binLocation.toUpperCase() === itemData?.system_bin?.toUpperCase();

    return (
        <KeyboardAvoidingView
            behavior={Platform.OS === 'ios' ? 'padding' : undefined}
            style={styles.flex}
        >
            <ScrollView
                contentContainerStyle={styles.scrollContent}
                keyboardShouldPersistTaps="handled"
            >
                <View style={styles.header}>
                    <Text style={styles.headerTitle}>Auditoría Libre</Text>
                    <TouchableOpacity
                        onPress={resetAll}
                        style={styles.resetButton}
                    >
                        <Text style={styles.resetText}>REINICIAR</Text>
                    </TouchableOpacity>
                </View>

                {!isConnected && (
                    <View style={styles.offlineBanner}>
                        <Icon
                            name="cloud-off-outline"
                            size={16}
                            color={fluent.colors.error}
                        />
                        <Text style={styles.offlineBannerText}>
                            Sin conexión — Los registros se guardarán localmente
                            y se enviarán al recuperar la red.
                        </Text>
                    </View>
                )}

                <View style={styles.card}>
                    <View style={styles.inputGroup}>
                        <Text style={styles.label}>Ubicación (BIN)</Text>
                        <View style={styles.inputRow}>
                            <TextInput
                                ref={binRef}
                                style={styles.input}
                                value={binLocation}
                                onChangeText={(val) =>
                                    setBinLocation(val.toUpperCase())
                                }
                                placeholder="Escanea o escribe BIN"
                                autoCapitalize="characters"
                                onSubmitEditing={() => itemRef.current?.focus()}
                            />
                            <TouchableOpacity
                                style={styles.scanIconButton}
                                onPress={() => {
                                    setScanTarget('bin');
                                    setScannerOpen(true);
                                }}
                            >
                                <Icon
                                    name="barcode-scan"
                                    size={24}
                                    color={fluent.colors.neutralPrimary}
                                />
                            </TouchableOpacity>
                        </View>
                    </View>

                    <View style={styles.inputGroup}>
                        <Text style={styles.label}>Ítem / SKU</Text>
                        <View style={styles.inputRow}>
                            <TextInput
                                ref={itemRef}
                                style={styles.input}
                                value={itemCode}
                                onChangeText={(val) =>
                                    setItemCode(val.toUpperCase())
                                }
                                placeholder="Escanea o escribe SKU"
                                autoCapitalize="characters"
                                returnKeyType="search"
                                onSubmitEditing={() => handleSearchItem()}
                            />
                            <TouchableOpacity
                                style={[
                                    styles.searchIconButton,
                                    (loading || !itemCode.trim()) &&
                                        styles.searchIconButtonDisabled,
                                ]}
                                onPress={() => handleSearchItem()}
                                disabled={loading || !itemCode.trim()}
                                accessibilityLabel="Buscar ítem manualmente"
                            >
                                {loading ? (
                                    <ActivityIndicator
                                        size="small"
                                        color={fluent.colors.white}
                                    />
                                ) : (
                                    <Icon
                                        name="magnify"
                                        size={24}
                                        color={fluent.colors.white}
                                    />
                                )}
                            </TouchableOpacity>
                            <TouchableOpacity
                                style={styles.scanIconButton}
                                onPress={() => {
                                    setScanTarget('item');
                                    setScannerOpen(true);
                                }}
                            >
                                <Icon
                                    name="barcode-scan"
                                    size={24}
                                    color={fluent.colors.neutralPrimary}
                                />
                            </TouchableOpacity>
                        </View>
                    </View>

                    <View style={styles.descriptionBox}>
                        <Text style={styles.descriptionLabel}>Descripción</Text>
                        <Text style={styles.descriptionText} numberOfLines={2}>
                            {loading
                                ? 'Buscando...'
                                : itemData?.description ||
                                  '— ESPERANDO ENTRADA —'}
                        </Text>
                    </View>

                    <View style={styles.inputGroup}>
                        <Text style={styles.label}>Cant. Física</Text>
                        <View style={styles.qtyRow}>
                            <TextInput
                                ref={qtyRef}
                                style={[
                                    styles.input,
                                    styles.qtyInput,
                                    styles.qtyInputMargin,
                                ]}
                                value={physicalQty}
                                onChangeText={setPhysicalQty}
                                placeholder="0"
                                keyboardType="numeric"
                                onSubmitEditing={handleSave}
                            />
                            <TouchableOpacity
                                style={[
                                    styles.saveButton,
                                    (isSaving || !itemData) &&
                                        styles.saveButtonDisabled,
                                ]}
                                onPress={handleSave}
                                disabled={isSaving || !itemData}
                            >
                                {isSaving ? (
                                    <ActivityIndicator color="#fff" />
                                ) : (
                                    <Text style={styles.saveButtonText}>
                                        CONFIRMAR
                                    </Text>
                                )}
                            </TouchableOpacity>
                        </View>
                    </View>

                    <View style={styles.divider} />

                    <Text style={styles.analysisLabel}>
                        ANÁLISIS DE INVENTARIO
                    </Text>
                    <View style={styles.analysisGrid}>
                        <View style={styles.analysisItem}>
                            <Text style={styles.analysisField}>Auditoría</Text>
                            <Text style={styles.analysisValue}>
                                {physicalQty || 0}
                            </Text>
                        </View>
                    </View>

                    {Boolean(itemData && binLocation) && (
                        <View
                            style={[
                                styles.binStatus,
                                isBinMatch
                                    ? styles.binMatch
                                    : styles.binMismatch,
                            ]}
                        >
                            <Icon
                                name={
                                    isBinMatch ? 'check-circle' : 'alert-circle'
                                }
                                size={20}
                                color={
                                    isBinMatch
                                        ? fluent.colors.success
                                        : fluent.colors.error
                                }
                            />
                            <View style={styles.binStatusTextContainer}>
                                <Text
                                    style={[
                                        styles.binStatusTitle,
                                        {
                                            color: isBinMatch
                                                ? fluent.colors.success
                                                : fluent.colors.error,
                                        },
                                    ]}
                                >
                                    {isBinMatch
                                        ? 'UBICACIÓN CORRECTA'
                                        : 'DISCREPANCIA DE UBICACIÓN'}
                                </Text>
                                {!isBinMatch && (
                                    <Text style={styles.binStatusSub}>
                                        SISTEMA INDICA:{' '}
                                        {itemData?.system_bin || 'NO DEFINIDA'}
                                    </Text>
                                )}
                            </View>
                        </View>
                    )}
                </View>

                {recentAudits.length > 0 && (
                    <View style={styles.recentSection}>
                        <Text style={styles.recentTitle}>
                            ÚLTIMOS REGISTROS
                        </Text>
                        {recentAudits.map((audit) => (
                            <View key={audit.id} style={styles.auditItem}>
                                <View style={styles.auditMain}>
                                    <View style={styles.auditCodeRow}>
                                        <Text
                                            selectable
                                            style={styles.auditCode}
                                        >
                                            {audit.item_code}
                                        </Text>
                                        {audit.offline && (
                                            <View style={styles.offlineBadge}>
                                                <Text
                                                    style={
                                                        styles.offlineBadgeText
                                                    }
                                                >
                                                    PENDIENTE
                                                </Text>
                                            </View>
                                        )}
                                    </View>
                                    <Text selectable style={styles.auditBin}>
                                        {audit.bin_location}
                                    </Text>
                                </View>
                                <View style={styles.auditSecondary}>
                                    <Text style={styles.auditQty}>
                                        {audit.physical_qty}
                                    </Text>
                                    <Text style={styles.auditTime}>
                                        {new Date(
                                            audit.executed_date
                                        ).toLocaleTimeString([], {
                                            hour: '2-digit',
                                            minute: '2-digit',
                                        })}
                                    </Text>
                                </View>
                            </View>
                        ))}
                    </View>
                )}
            </ScrollView>

            <ScannerModal
                visible={scannerOpen}
                onScan={handleScan}
                onClose={() => setScannerOpen(false)}
            />
        </KeyboardAvoidingView>
    );
};

const styles = StyleSheet.create({
    flex: { flex: 1 },
    scrollContent: { padding: 14, paddingBottom: 40 },
    header: {
        flexDirection: 'row',
        justifyContent: 'space-between',
        alignItems: 'center',
        marginBottom: 14,
    },
    headerTitle: {
        fontSize: 16,
        fontWeight: '600',
        color: fluent.colors.neutralPrimary,
    },
    resetButton: { padding: 4 },
    resetText: {
        fontSize: 11,
        fontWeight: '700',
        color: fluent.colors.error,
        letterSpacing: 0.5,
    },
    offlineBanner: {
        flexDirection: 'row',
        alignItems: 'center',
        backgroundColor: fluent.colors.errorLight,
        borderWidth: 1,
        borderColor: fluent.colors.errorBorder,
        borderRadius: fluent.radius.xs,
        paddingHorizontal: 10,
        paddingVertical: 8,
        marginBottom: 12,
        gap: 8,
    },
    offlineBannerText: {
        flex: 1,
        fontSize: 12,
        fontWeight: '600',
        color: fluent.colors.error,
    },
    card: {
        backgroundColor: fluent.colors.cardBg,
        borderRadius: fluent.radius.sm,
        padding: 16,
        borderWidth: 1,
        borderColor: fluent.colors.neutralLight,
        ...fluent.shadows.card,
    },
    inputGroup: { marginBottom: 14 },
    label: {
        fontSize: 11,
        fontWeight: '600',
        color: fluent.colors.neutralPrimary,
        marginBottom: 6,
        textTransform: 'uppercase',
        letterSpacing: 0.2,
    },
    inputRow: { flexDirection: 'row', alignItems: 'center' },
    input: {
        flex: 1,
        backgroundColor: fluent.colors.white,
        borderWidth: 1,
        borderColor: fluent.borders.color,
        borderRadius: fluent.radius.xs,
        padding: 10,
        fontSize: 15,
        color: fluent.colors.neutralPrimary,
        fontWeight: '600',
    },
    searchIconButton: {
        padding: 9,
        marginLeft: 8,
        backgroundColor: fluent.colors.primary,
        borderRadius: fluent.radius.xs,
        borderWidth: 1,
        borderColor: fluent.colors.primary,
        justifyContent: 'center',
        alignItems: 'center',
        minWidth: 44,
        minHeight: 44,
    },
    searchIconButtonDisabled: {
        backgroundColor: fluent.colors.neutralTertiaryAlt,
        borderColor: fluent.colors.neutralTertiaryAlt,
    },
    scanIconButton: {
        padding: 9,
        marginLeft: 8,
        backgroundColor: fluent.colors.neutralLighter,
        borderRadius: fluent.radius.xs,
        borderWidth: 1,
        borderColor: fluent.borders.color,
    },
    descriptionBox: {
        backgroundColor: fluent.colors.neutralLighterAlt,
        padding: 12,
        borderRadius: fluent.radius.xs,
        borderWidth: 1,
        borderColor: fluent.borders.color,
        marginBottom: 14,
    },
    descriptionLabel: {
        fontSize: 10,
        fontWeight: '600',
        color: fluent.colors.neutralSecondary,
        marginBottom: 4,
        textTransform: 'uppercase',
    },
    descriptionText: {
        fontSize: 14,
        fontWeight: '600',
        color: fluent.colors.neutralPrimary,
    },
    qtyRow: { flexDirection: 'row', alignItems: 'center' },
    qtyInput: {
        textAlign: 'center',
        fontSize: 20,
        fontWeight: 'bold',
        borderColor: fluent.colors.primary,
        borderWidth: 1.5,
    },
    qtyInputMargin: { marginRight: 10 },
    saveButton: {
        backgroundColor: fluent.colors.primary,
        borderRadius: fluent.radius.xs,
        height: 46,
        paddingHorizontal: 20,
        justifyContent: 'center',
        alignItems: 'center',
        flex: 1,
        ...fluent.shadows.card,
    },
    saveButtonDisabled: { backgroundColor: fluent.colors.neutralTertiaryAlt },
    saveButtonText: {
        color: fluent.colors.white,
        fontSize: 13,
        fontWeight: '600',
        letterSpacing: 0.3,
    },
    divider: {
        height: 1,
        backgroundColor: fluent.colors.neutralLight,
        marginVertical: 16,
    },
    analysisLabel: {
        fontSize: 11,
        fontWeight: '600',
        color: fluent.colors.neutralSecondary,
        marginBottom: 10,
        textAlign: 'center',
        letterSpacing: 0.5,
    },
    analysisGrid: {
        flexDirection: 'row',
        justifyContent: 'space-between',
        backgroundColor: fluent.colors.neutralLighterAlt,
        borderRadius: fluent.radius.xs,
        padding: 12,
    },
    analysisItem: { alignItems: 'center', flex: 1 },
    analysisField: {
        fontSize: 10,
        color: fluent.colors.neutralSecondary,
        marginBottom: 4,
        fontWeight: '500',
    },
    analysisValue: {
        fontSize: 16,
        fontWeight: '700',
        color: fluent.colors.neutralPrimary,
    },
    binStatus: {
        marginTop: 14,
        padding: 10,
        borderRadius: fluent.radius.xs,
        flexDirection: 'row',
        alignItems: 'center',
        borderWidth: 1,
    },
    binMatch: {
        backgroundColor: fluent.colors.successLight,
        borderColor: fluent.colors.successLight,
    },
    binMismatch: {
        backgroundColor: fluent.colors.errorLight,
        borderColor: fluent.colors.errorBorder,
    },
    binStatusTextContainer: { marginLeft: 10 },
    binStatusTitle: { fontSize: 11, fontWeight: '700' },
    binStatusSub: {
        fontSize: 10,
        color: fluent.colors.error,
        marginTop: 2,
        fontWeight: '500',
    },
    recentSection: { marginTop: 20 },
    recentTitle: {
        fontSize: 11,
        fontWeight: '600',
        color: fluent.colors.neutralSecondary,
        marginBottom: 10,
        letterSpacing: 0.5,
    },
    auditItem: {
        flexDirection: 'row',
        backgroundColor: fluent.colors.cardBg,
        padding: 12,
        borderRadius: fluent.radius.sm,
        marginBottom: 8,
        borderWidth: 1,
        borderColor: fluent.colors.neutralLight,
        alignItems: 'center',
        justifyContent: 'space-between',
        ...fluent.shadows.card,
    },
    auditMain: { flex: 1 },
    auditCodeRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    offlineBadge: {
        backgroundColor: fluent.colors.warningLight,
        borderWidth: 1,
        borderColor: fluent.colors.warningBorder,
        borderRadius: fluent.radius.xs,
        paddingHorizontal: 5,
        paddingVertical: 1,
    },
    offlineBadgeText: {
        fontSize: 9,
        fontWeight: '700',
        color: fluent.colors.warningText,
    },
    auditCode: {
        fontSize: 14,
        fontWeight: '600',
        color: fluent.colors.primaryDarker,
    },
    auditBin: {
        fontSize: 12,
        color: fluent.colors.neutralSecondary,
        marginTop: 2,
    },
    auditSecondary: { alignItems: 'flex-end' },
    auditQty: { fontSize: 16, fontWeight: '700', color: fluent.colors.primary },
    auditTime: {
        fontSize: 10,
        color: fluent.colors.neutralTertiary,
        marginTop: 2,
    },
});

export default ManualCount;
