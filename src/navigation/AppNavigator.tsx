import React, { useContext } from 'react';
import { NavigationContainer } from '@react-navigation/native';
import {
    createNativeStackNavigator,
    type NativeStackHeaderProps,
} from '@react-navigation/native-stack';
import {
    View,
    Text,
    ActivityIndicator,
    StyleSheet,
    TouchableOpacity,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Icon from 'react-native-vector-icons/MaterialCommunityIcons';
import { AuthContext } from '../context/AuthContext';
import LoginScreen from '../screens/LoginScreen';
import DashboardScreen from '../screens/DashboardScreen';
import StockScreen from '../screens/StockScreen';
import SpotCheckScreen from '../screens/SpotCheckScreen';
import CountsScreen from '../screens/CountsScreen';
import W2WScreen from '../screens/W2WScreen';
import PickingScreen from '../screens/PickingScreen';
import InboundScreen from '../screens/InboundScreen';
import SyncStatusHeader from '../components/SyncStatusHeader';
import fluent from '../theme/fluent';

export type RootStackParamList = {
    Login: undefined;
    Dashboard: undefined;
    Stock: undefined;
    SpotCheck: undefined;
    Counts: { initialTab?: 'cyclic' | 'manual' } | undefined;
    W2W: undefined;
    Picking: undefined;
    Inbound: undefined;
};

const Stack = createNativeStackNavigator<RootStackParamList>();

const renderHeaderRight = (hasUser: boolean): React.ReactNode =>
    hasUser ? <SyncStatusHeader /> : null;

const CompactHeader: React.FC<NativeStackHeaderProps> = ({
    navigation,
    route,
    options,
    back,
}) => {
    const insets = useSafeAreaInsets();
    const title = options.title ?? route.name;
    const tintColor = options.headerTintColor || fluent.colors.primary;

    return (
        <View style={[styles.compactHeaderWrapper, { paddingTop: insets.top }]}>
            <View style={styles.compactHeaderBar}>
                <View style={styles.compactHeaderLeft}>
                    {options.headerLeft ? (
                        options.headerLeft({
                            canGoBack: Boolean(back),
                            tintColor,
                        })
                    ) : back ? (
                        <TouchableOpacity
                            onPress={() => navigation.goBack()}
                            style={styles.backButton}
                            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                            accessibilityLabel="Volver"
                        >
                            <Icon
                                name="arrow-left"
                                size={22}
                                color={tintColor}
                            />
                        </TouchableOpacity>
                    ) : null}
                    <Text style={styles.compactHeaderTitle} numberOfLines={1}>
                        {title}
                    </Text>
                </View>
                <View style={styles.compactHeaderRight}>
                    {options.headerRight
                        ? options.headerRight({
                              canGoBack: Boolean(back),
                              tintColor,
                          })
                        : null}
                </View>
            </View>
        </View>
    );
};

const renderCompactHeader = (props: NativeStackHeaderProps) => (
    <CompactHeader {...props} />
);

const AppNavigator: React.FC = () => {
    const { splashLoading, userInfo, logout } = useContext(AuthContext);

    if (splashLoading) {
        return (
            <View style={styles.splashContainer}>
                <ActivityIndicator size="large" color={fluent.colors.primary} />
            </View>
        );
    }

    const renderDashboardHeaderLeft = (): React.ReactNode => (
        <TouchableOpacity onPress={() => logout()} style={styles.logoutButton}>
            <Icon name="logout" size={22} color={fluent.colors.error} />
        </TouchableOpacity>
    );

    return (
        <NavigationContainer>
            <Stack.Navigator
                screenOptions={{
                    headerShown: Boolean(userInfo),
                    header: renderCompactHeader,
                    headerRight: () => renderHeaderRight(Boolean(userInfo)),
                    headerTintColor: fluent.colors.primary,
                }}
            >
                {userInfo ? (
                    <>
                        <Stack.Screen
                            name="Dashboard"
                            component={DashboardScreen}
                            options={{
                                title: 'LogixMobile',
                                headerLeft: renderDashboardHeaderLeft,
                            }}
                        />
                        <Stack.Screen
                            name="Stock"
                            component={StockScreen}
                            options={{ title: 'Inventario' }}
                        />
                        <Stack.Screen
                            name="SpotCheck"
                            component={SpotCheckScreen}
                            options={{ title: 'Spot Check', headerShown: false }}
                        />
                        <Stack.Screen
                            name="Counts"
                            component={CountsScreen}
                            options={{ title: 'Conteos' }}
                        />
                        <Stack.Screen
                            name="W2W"
                            component={W2WScreen}
                            options={{ title: 'Conteo W2W' }}
                        />
                        <Stack.Screen
                            name="Picking"
                            component={PickingScreen}
                            options={{ title: 'Picking' }}
                        />
                        <Stack.Screen
                            name="Inbound"
                            component={InboundScreen}
                            options={{ title: 'Entradas' }}
                        />
                    </>
                ) : (
                    <Stack.Screen
                        name="Login"
                        component={LoginScreen}
                        options={{ headerShown: false }}
                    />
                )}
            </Stack.Navigator>
        </NavigationContainer>
    );
};

const styles = StyleSheet.create({
    splashContainer: {
        flex: 1,
        justifyContent: 'center',
        alignItems: 'center',
        backgroundColor: '#fff',
    },
    logoutButton: {
        marginLeft: 0,
        paddingRight: 10,
        paddingVertical: 4,
    },
    compactHeaderWrapper: {
        backgroundColor: fluent.colors.white,
        borderBottomWidth: 1,
        borderBottomColor: fluent.colors.neutralLight,
    },
    compactHeaderBar: {
        height: 40,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: 10,
    },
    compactHeaderLeft: {
        flexDirection: 'row',
        alignItems: 'center',
        flex: 1,
        minWidth: 0,
    },
    backButton: {
        paddingRight: 10,
        paddingVertical: 4,
        justifyContent: 'center',
        alignItems: 'center',
    },
    compactHeaderTitle: {
        fontWeight: '600',
        fontSize: 15,
        color: fluent.colors.neutralPrimary,
        flexShrink: 1,
    },
    compactHeaderRight: {
        flexDirection: 'row',
        alignItems: 'center',
        marginLeft: 8,
    },
});

export default AppNavigator;
