import React from 'react';
import { StyleProp, StyleSheet, TextStyle, View } from 'react-native';
import { Text } from './ScaledText';
import {
  ShowNoteBlock,
  ShowNoteSegment,
  ShowNotesDocument,
} from '../engine/utils/showNotesDocument';
import { PINE_TYPOGRAPHY } from '../theme/themeModel';
import { useTextScale } from '../theme/textSizeContext';

/** Indent per list level. Equal to the bullet column, so a nested bullet sits under its parent's text. */
const LIST_INDENT = 20;
const BULLET_COLUMN_WIDTH = LIST_INDENT;
/** Ordered markers ("10.") need a wider column; sized in ems so it scales with the text. */
const NUMBER_COLUMN_EM = 1.9;
const BLOCK_GAP = 10;
const LIST_ITEM_GAP = 5;
const HEADING_SCALE = 1.15;
const FALLBACK_FONT_SIZE = 17;
const ACTIVE_TIMESTAMP_PREFIX = '▸ ';

export interface ShowNotesViewProps {
  notes: ShowNotesDocument;
  /** Segment index of the timestamp to highlight, or -1. */
  activeTimestampIndex: number;
  /** Body text size, line height and colour. Each screen keeps its own look. */
  textStyle: StyleProp<TextStyle>;
  linkStyle: StyleProp<TextStyle>;
  timestampStyle: StyleProp<TextStyle>;
  activeTimestampStyle: StyleProp<TextStyle>;
  onOpenUrl: (url: string) => void;
  onTimestampPress: (ms: number, label: string) => void;
  selectable?: boolean;
}

interface BlockProps extends ShowNotesViewProps {
  block: ShowNoteBlock;
  /** The authored body size; `Text` applies the Text Size to it. */
  fontSize: number;
  /** The Text Size factor here, for widths that must grow with the text. */
  textScale: number;
}

/** Show notes as paragraphs, headings and nested lists with hanging indents. */
export const ShowNotesView = React.memo(function ShowNotesView(props: ShowNotesViewProps) {
  const fontSize = StyleSheet.flatten(props.textStyle)?.fontSize ?? FALLBACK_FONT_SIZE;
  const textScale = useTextScale();
  const { blocks } = props.notes;
  return (
    <View>
      {blocks.map((block, i) => (
        <View key={i} style={{ marginTop: gapBefore(blocks[i - 1], block) }}>
          {block.kind === 'listItem' ? (
            <ListItemRow {...props} block={block} fontSize={fontSize} textScale={textScale} />
          ) : (
            <BlockText {...props} block={block} fontSize={fontSize} textScale={textScale} />
          )}
        </View>
      ))}
    </View>
  );
});

function gapBefore(previous: ShowNoteBlock | undefined, block: ShowNoteBlock): number {
  if (!previous) return 0;
  return previous.kind === 'listItem' && block.kind === 'listItem' ? LIST_ITEM_GAP : BLOCK_GAP;
}

function ListItemRow(props: BlockProps) {
  const { block, fontSize, textScale } = props;
  const ordered = block.ordered === true;
  // A bullet is decoration; a number carries meaning, so screen readers keep it.
  const readMarker = ordered && block.marker !== undefined;
  // Every block of an ordered list uses the number column, so an item's later blocks stay aligned.
  const markerWidth = Math.round(
    (ordered ? fontSize * NUMBER_COLUMN_EM : BULLET_COLUMN_WIDTH) * textScale
  );
  return (
    <View style={[styles.itemRow, { marginLeft: block.depth * LIST_INDENT * textScale }]}>
      <Text
        accessibilityElementsHidden={!readMarker}
        importantForAccessibility={readMarker ? 'auto' : 'no-hide-descendants'}
        style={[props.textStyle, { width: markerWidth }, ordered && styles.number]}
      >
        {block.marker ?? ''}
      </Text>
      <BlockText {...props} />
    </View>
  );
}

function BlockText(props: BlockProps) {
  const { block } = props;
  const heading = block.kind === 'heading';
  return (
    <Text
      accessibilityRole={heading ? 'header' : undefined}
      selectable={props.selectable}
      style={[
        props.textStyle,
        block.kind === 'listItem' && styles.itemText,
        heading && headingStyle(props),
      ]}
    >
      {block.segments.map((segment) => renderSegment(segment, props))}
    </Text>
  );
}

function headingStyle(props: BlockProps): TextStyle {
  const lineHeight = StyleSheet.flatten(props.textStyle)?.lineHeight;
  return {
    fontSize: Math.round(props.fontSize * HEADING_SCALE),
    lineHeight: lineHeight ? Math.round(lineHeight * HEADING_SCALE) : undefined,
    fontWeight: '700',
  };
}

function emphasisStyle(segment: ShowNoteSegment): StyleProp<TextStyle> {
  return [segment.bold && styles.bold, segment.italic && styles.italic];
}

function renderSegment(segment: ShowNoteSegment, props: ShowNotesViewProps) {
  const emphasis = emphasisStyle(segment);
  if (segment.type === 'url') {
    const url = segment.href ?? segment.value;
    return (
      <Text
        key={segment.index}
        accessibilityRole="link"
        onPress={() => props.onOpenUrl(url)}
        style={[emphasis, props.linkStyle]}
      >
        {segment.value}
      </Text>
    );
  }
  if (segment.type === 'timestamp' && segment.ms !== undefined) {
    return renderTimestamp(segment, segment.ms, props);
  }
  return (
    <Text key={segment.index} style={emphasis}>
      {segment.value}
    </Text>
  );
}

function renderTimestamp(segment: ShowNoteSegment, ms: number, props: ShowNotesViewProps) {
  const active = segment.index === props.activeTimestampIndex;
  return (
    <Text
      key={segment.index}
      accessibilityRole="button"
      onPress={() => props.onTimestampPress(ms, segment.value)}
      style={[emphasisStyle(segment), props.timestampStyle, active && props.activeTimestampStyle]}
    >
      {active ? `${ACTIVE_TIMESTAMP_PREFIX}${segment.value}` : segment.value}
    </Text>
  );
}

const styles = StyleSheet.create({
  itemRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
  },
  itemText: {
    flex: 1,
    flexShrink: 1,
  },
  number: {
    textAlign: 'right',
    paddingRight: 6,
    ...PINE_TYPOGRAPHY.tabular,
  },
  bold: {
    fontWeight: '700',
  },
  italic: {
    fontStyle: 'italic',
  },
});
