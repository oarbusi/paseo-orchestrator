import type { PluginTheme } from "@getpaseo/plugin";
import { Pressable, Text, View } from "react-native";

export function Chip({ label, color, theme }: { label: string; color: string; theme: PluginTheme }) {
  return (
    <View style={{ borderWidth: 1, borderColor: color, borderRadius: 999, paddingHorizontal: 8, paddingVertical: 2, flexShrink: 0, alignSelf: "flex-start" }}>
      <Text style={{ color, fontSize: 12, fontWeight: "600" }}>{label}</Text>
    </View>
  );
}

export function Button({ label, onPress, theme, primary }: { label: string; onPress: () => void; theme: PluginTheme; primary?: boolean }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={{
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 8,
        alignSelf: "flex-start",
        backgroundColor: primary ? theme.colors.accent : theme.colors.surface2,
      }}
    >
      <Text style={{ color: primary ? theme.colors.accentForeground : theme.colors.foreground, fontSize: 13 }}>{label}</Text>
    </Pressable>
  );
}
