import { Stack } from 'expo-router';
import { Text, View } from 'react-native';

import { APP_NAME, formatScreenTitle } from '../src/shared/app-info';

// Esqueleto (OQ-16): a tela de ponto chega no M2.
export default function HomeScreen() {
  return (
    <View>
      <Stack.Screen options={{ title: formatScreenTitle('Início') }} />
      <Text>{APP_NAME}</Text>
    </View>
  );
}
