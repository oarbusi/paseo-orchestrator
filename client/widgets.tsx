import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";

export function Chip({ label, color, theme }: { label: string; color: string; theme: PluginTheme }) {
  return (
    <View style={{ borderWidth: 1, borderColor: color, borderRadius: 999, paddingHorizontal: 8, paddingVertical: 2, flexShrink: 0, alignSelf: "flex-start" }}>
      <Text style={{ color, fontSize: 12, fontWeight: "600" }}>{label}</Text>
    </View>
  );
}

export function Button({ label, onPress, theme, primary, variant, icon }: {
  label: string;
  onPress: () => void;
  theme: PluginTheme;
  primary?: boolean;
  /** "focused" fills the button; "open" outlines it in the accent color. */
  variant?: "open" | "focused";
  /** Optional leading Lucide icon name. */
  icon?: string;
}) {
  const filled = primary || variant === "focused";
  const textColor = filled ? theme.colors.accentForeground : theme.colors.foreground;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 8,
        alignSelf: "flex-start",
        backgroundColor: filled ? theme.colors.accent : theme.colors.surface2,
        borderWidth: 1,
        borderColor: variant === "open" ? theme.colors.accent : "transparent",
      }}
    >
      {icon ? <Icon name={icon} size={14} color={textColor} /> : null}
      <Text style={{ color: textColor, fontSize: 13 }}>{label}</Text>
    </Pressable>
  );
}

/** A compact square icon-only button for frequent, recognizable actions. */
export function IconButton({ icon, label, onPress, theme }: { icon: string; label: string; onPress: () => void; theme: PluginTheme }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={{
        paddingHorizontal: 8,
        paddingVertical: 7,
        borderRadius: 8,
        alignSelf: "flex-start",
        backgroundColor: theme.colors.surface2,
      }}
    >
      <Icon name={icon} size={16} color={theme.colors.foreground} />
    </Pressable>
  );
}
