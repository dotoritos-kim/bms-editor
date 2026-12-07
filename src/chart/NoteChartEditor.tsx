/**
 * NoteChartEditor Component
 *
 * Component that displays a BMS note chart in editable form.
 * Module structure:
 *   editor/types.ts         — types, constants, interfaces
 *   editor/editorUtils.ts   — pure utility functions (snap, color, conversion)
 *   editor/gridRenderers.tsx — lane/measure line/BPM/STOP renderers
 *   editor/noteRenderers.tsx — note/hover/ghost/effect renderers
 *   editor/EditorToolbar.tsx — editor toolbar
 */

import React, { useEffect, useMemo, useState, useCallback, useRef } from 'react';

/** True when a keyboard event originates from a text-entry element (input, textarea, select, contenteditable). */
/** Chart keys stay off while an overlay / modal (keysInert) or any dialog, such as the app's leave confirmation, owns the keyboard. */
function isKeyboardBlocked(keysInert: boolean): boolean {
  return keysInert || document.querySelector('[role="dialog"][aria-modal="true"]') !== null;
}

function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return true;
  return target.isContentEditable;
}
import { Canvas, useThree, useFrame, ThreeEvent } from '@react-three/fiber';
import * as THREE from 'three';
import { cn } from '../utils';
import type { NoteType, EditableBMSNote } from '@rhythm-archive/bms-core';
import { generateLaneConfig } from './laneConfig';

// Sub-module imports
import {
  DEFAULT_NOTE_HEIGHT,
  isLayerInteractable,
  type NoteChartEditorProps,
  type CoordConverter,
  type LayerKey,
} from './editor/types';

/** Default beatScale per key mode (px/beat) */
function defaultBeatScaleForKeyMode(keyMode: string): number {
  if (['4K', '5K', '6K', '7K'].includes(keyMode)) return 20;
  if (['8K', '9K', '10K'].includes(keyMode)) return 15;
  if (['12K', '14K'].includes(keyMode)) return 12;
  if (['18K', '24K'].includes(keyMode)) return 8;
  if (keyMode === '48K') return 4;
  return 20;
}
import { NoteHeightContext, useNoteHeight, getBgmLaneId, isBgmLaneId, bgmLaneIdToChannel } from './editor/editorUtils';
import { snapBeatToMeasureGrid, minLongNoteEnd, measureFractionToBeat } from './editor/measureGrid';
import { LanesRenderer, MeasureLinesRenderer, BpmMarkersRenderer, StopMarkersRenderer, CurrentMeasureHighlight } from './editor/gridRenderers';
import { NotesRenderer, HoverPreview, RubberBandRect, DragGhostNotes, NotePassEffect, EditorJudgmentLine, SnapLockLine } from './editor/noteRenderers';
import {
  sortNotesByBeat, lowerBoundByBeat, upperBoundByBeat, findClosestNoteByBeat,
  noteHitHalfHeight, shortNoteHandleRange, findClosestLongNoteEnd, findLongNoteBodyAt,
} from './editor/noteIndex';

/** Pointer travel (screen px) below which a press on a note is a click, not a drag. */
const DRAG_THRESHOLD_PX = 4;

/** Canvas width vs. visible width in screen px (horizontal scrollbar extents). */
interface HScrollMetrics { contentPx: number; viewPx: number }

/** Height (px) of the horizontal scrollbar shown when the lanes overflow. */
const H_SCROLLBAR_PX = 12;

/** Only playable lane notes can become long notes. */
function canBeLongNote(note: EditableBMSNote): boolean {
  return (note.noteType === undefined || note.noteType === 'playable') && note.column !== undefined;
}

/** Translucent head / body / end preview of a long note being created or resized (head only once shrunk to a short note). */
function LongNotePreview({ x, width, startY, endY, noteHeight, color }: {
  x: number; width: number; startY: number; endY: number; noteHeight: number; color: string;
}) {
  if (endY <= startY) {
    // Shrunk back to a short note: only the head remains
    return <mesh position={[x, startY, 3]}><planeGeometry args={[width, noteHeight]} /><meshBasicMaterial color={color} transparent opacity={0.6} /></mesh>;
  }
  return (
    <group>
      <mesh position={[x, startY, 3]}><planeGeometry args={[width, noteHeight]} /><meshBasicMaterial color={color} transparent opacity={0.6} /></mesh>
      <mesh position={[x, (startY + endY) / 2, 2]}><planeGeometry args={[width, Math.abs(endY - startY)]} /><meshBasicMaterial color={color} transparent opacity={0.25} /></mesh>
      <mesh position={[x, endY, 3]}><planeGeometry args={[width, noteHeight]} /><meshBasicMaterial color={color} transparent opacity={0.6} /></mesh>
    </group>
  );
}

// Re-exports for backwards compatibility
export { EditorToolbar } from './editor/EditorToolbar';
export {
  GRID_SNAP_OPTIONS,
  DEFAULT_LAYER_SETTINGS,
  DEFAULT_LAYER_CONFIG,
  isLayerInteractable,
  isLayerVisible,
  getLayerOpacity,
} from './editor/types';
export type {
  EditorTool,
  SelectedNoteType,
  GridSnap,
  NoteChartEditorProps,
  NoteConvertTarget,
  DragAxisLock,
  ZoomControl,
  CustomNoteColors,
  LayerKey,
  LayerSettings,
  LayerConfig,
} from './editor/types';

/** Internal editor canvas component */
function EditorCanvas({
  keysInert = false,
  notes,
  keyMode,
  totalBeats,
  beatScale: initialBeatScale = 20,
  activeTool,
  gridSnap,
  snapEnabled = true,
  gridSnapOverrides,
  layerConfig,
  selectedNotes,
  selectedNoteType,
  currentKeysound,
  bpmChanges,
  stopEvents,
  baseBpm,
  timeSignatures,
  onNoteAdd,
  onNoteDelete,
  onNoteMove,
  onNoteSelect,
  onNoteUpdate,
  onNotesConvert,
  onBpmChange,
  onBpmRequest,
  onBpmEditRequest,
  onStopRequest,
  onStopEditRequest,
  onStopDelete,
  onKeysoundAssign,
  onDropKeysound: _onDropKeysound,
  onNoteHover,
  highlightKeysound,
  scrollToBeat: externalScrollBeat,
  onScrollChange,
  coordConverterRef,
  scrollBeatImperativeRef,
  bgmChannelCount,
  bgmLanesInView,
  dragAxisLock = 'free',
  zoomControlRef,
  onBeatScaleChange,
  customColors,
  hScrollElRef,
  hScrollPanRef,
  onHScrollMetrics,
}: Omit<NoteChartEditorProps, 'height' | 'className' | 'hasUnsavedChanges' | 'branchName' | 'noteHeight'> & {
  coordConverterRef?: React.MutableRefObject<CoordConverter | null>;
  scrollBeatImperativeRef?: React.RefObject<number>;
  /** Horizontal scrollbar element (Shift+wheel scrolls it) */
  hScrollElRef: React.RefObject<HTMLDivElement | null>;
  /** Horizontal scroll offset in screen px (scrollbar scrollLeft) */
  hScrollPanRef: React.RefObject<number>;
  /** Reports the content / viewport width in screen px for the scrollbar */
  onHScrollMetrics: (metrics: HScrollMetrics) => void;
}) {
  const { camera, gl, size } = useThree();
  const noteHeight = useNoteHeight();
  const [scrollBeat, setScrollBeat] = useState(-4); // Start slightly below beat 0 so bottom edge isn't flush with window
  const [beatScale, setBeatScale] = useState(() =>
    initialBeatScale === 20 ? defaultBeatScaleForKeyMode(keyMode) : initialBeatScale
  );
  const [isDragging, setIsDragging] = useState(false);
  const [dragStart, setDragStart] = useState<{ x: number; y: number } | null>(null);
  const [hoverPosition, setHoverPosition] = useState<{ beat: number; column: string; snapped: boolean } | null>(null);
  const [resizing, setResizing] = useState<{ noteId: string; startEndBeat: number } | null>(null);
  const [rubberBand, setRubberBand] = useState<{ startX: number; startY: number; endX: number; endY: number } | null>(null);
  const [dragDelta, setDragDelta] = useState<{ beatDelta: number; columnDelta: number } | null>(null);
  // LN drag creation state
  const [lnDragCreate, setLnDragCreate] = useState<{ startBeat: number; column: string; currentEndBeat: number } | null>(null);
  // Snap guideline: nearest note beat when hovering/dragging
  const [snapGuideBeat, setSnapGuideBeat] = useState<number | null>(null);
  const pointerUpProcessedRef = useRef(false);
  // Notes being dragged, fixed at pointer-down (the selection prop may lag a render behind)
  const dragNoteIdsRef = useRef<string[]>([]);
  // Screen position of the pointer-down that started a drag / resize
  const pressClientRef = useRef({ x: 0, y: 0 });
  // Axis a 'auto' axis-locked drag settled on (null until the pointer has moved)
  const dragAxisRef = useRef<'x' | 'y' | null>(null);
  const pendingBeatScaleRef = useRef<number | null>(null);
  // Suppress hover preview during scroll (wheel)
  const scrollSuppressRef = useRef(false);
  const scrollSuppressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const initialBeatScaleReportedRef = useRef(false);
  // Double-click detection for stop/bpm editing in select mode
  const lastClickRef = useRef<{ time: number; x: number; y: number }>({ time: 0, x: 0, y: 0 });

  const scrollBeatRef = useRef(scrollBeat);
  const beatScaleRef = useRef(beatScale);
  const viewportBeatsRef = useRef(16);
  scrollBeatRef.current = scrollBeat;
  beatScaleRef.current = beatScale;

  const lanes = useMemo(() => generateLaneConfig(keyMode, bgmChannelCount), [keyMode, bgmChannelCount]);
  const totalWidth = useMemo(() => {
    const last = lanes[lanes.length - 1];
    return last ? last.x + last.width : 0;
  }, [lanes]);
  const totalHeight = totalBeats * beatScale;
  const offsetX = -totalWidth / 2;

  const CONTENT_PADDING = 85;
  const contentWidth = totalWidth + CONTENT_PADDING;
  // Width fitted on screen: every lane, or the key lanes + `bgmLanesInView`
  // BGM lanes (the rest is reached by scrolling sideways).
  const fitWidth = useMemo(() => {
    if (bgmLanesInView === undefined) return totalWidth;
    const firstBgm = lanes.findIndex((l) => l.isBgm);
    const lastShown = lanes[firstBgm + Math.max(1, Math.floor(bgmLanesInView)) - 1];
    return firstBgm < 0 || !lastShown ? totalWidth : lastShown.x + lastShown.width;
  }, [lanes, totalWidth, bgmLanesInView]);
  const viewContentWidth = fitWidth + CONTENT_PADDING;
  // Camera zoom the useFrame below converges to (fit content width, max 4x).
  const targetZoom = size.width > 0 && viewContentWidth > 0 ? Math.min(size.width / viewContentWidth, 4) : 1;

  // Scrollbar extents (screen px); no scrollbar when everything fits
  useEffect(() => {
    onHScrollMetrics({ contentPx: Math.ceil(contentWidth * targetZoom), viewPx: size.width });
  }, [contentWidth, targetZoom, size.width, onHScrollMetrics]);
  // World-space viewport height in beats. Must divide by the zoom: with a wide
  // lane layout (zoom < 1) the screen shows more beats than size.height / beatScale.
  const viewportBeats = size.height / (targetZoom > 0 ? targetZoom : 1) / beatScale;

  // Beat-sorted views for O(log N) hit-testing (shared by pointer handlers)
  const sortedNotes = useMemo(() => sortNotesByBeat(notes), [notes]);
  const longNotes = useMemo(() => notes.filter((n) => n.endBeat !== undefined), [notes]);
  const laneMap = useMemo(() => new Map(lanes.map((l) => [l.id, l])), [lanes]);

  // Sync external scroll position
  const prevExternalScrollRef = useRef(externalScrollBeat);
  const isExternalUpdateRef = useRef(false);
  useEffect(() => {
    if (externalScrollBeat !== undefined && externalScrollBeat !== prevExternalScrollRef.current) {
      prevExternalScrollRef.current = externalScrollBeat;
      const maxScroll = Math.max(0, totalBeats - viewportBeatsRef.current + 4);
      const clamped = Math.max(0, Math.min(maxScroll, externalScrollBeat));
      // Only flag it when the state actually changes — an unchanged value never runs the
      // effect below, and a stale flag would swallow the next user scroll.
      if (clamped !== scrollBeatRef.current) {
        isExternalUpdateRef.current = true;
        setScrollBeat(clamped);
      }
    }
  }, [externalScrollBeat, totalBeats]);

  useEffect(() => {
    if (isExternalUpdateRef.current) { isExternalUpdateRef.current = false; return; }
    onScrollChange?.(scrollBeat);
  }, [scrollBeat, onScrollChange]);

  // Mouse wheel scroll + Ctrl+Wheel zoom
  useEffect(() => {
    const handleWheel = (e: WheelEvent) => {
      e.preventDefault();
      // Suppress hover preview during scroll to avoid unintended keysound playback
      scrollSuppressRef.current = true;
      if (scrollSuppressTimerRef.current) clearTimeout(scrollSuppressTimerRef.current);
      scrollSuppressTimerRef.current = setTimeout(() => { scrollSuppressRef.current = false; }, 150);
      // Shift+wheel / sideways wheel → horizontal scroll (when the lanes overflow)
      const sideways = Math.abs(e.deltaX) > Math.abs(e.deltaY);
      const hScrollEl = hScrollElRef.current;
      if (hScrollEl && (e.shiftKey || sideways) && !(e.ctrlKey || e.metaKey)) {
        hScrollEl.scrollLeft += sideways ? e.deltaX : e.deltaY;
        return;
      }
      if (e.ctrlKey || e.metaKey) {
        const factor = e.deltaY > 0 ? (1 / 1.15) : 1.15;
        const newScale = Math.max(2, Math.min(200, Math.round(beatScaleRef.current * factor)));
        // Anchor zoom to cursor: keep the beat under the mouse fixed
        const rect = gl.domElement.getBoundingClientRect();
        const cursorYFraction = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
        const oldViewportBeats = viewportBeatsRef.current;
        const newViewportBeats = oldViewportBeats * beatScaleRef.current / newScale;
        const cursorBeat = scrollBeatRef.current + cursorYFraction * oldViewportBeats;
        const newScrollBeat = cursorBeat - cursorYFraction * newViewportBeats;
        const maxScroll = Math.max(0, totalBeats - newViewportBeats + 4);
        setBeatScale(newScale);
        pendingBeatScaleRef.current = newScale;
        // While playing, the view follows the playhead: zoom around it instead of moving
        // the scroll position (which would seek the playback).
        if (scrollBeatImperativeRef?.current !== undefined) return;
        setScrollBeat(Math.max(0, Math.min(maxScroll, newScrollBeat)));
      } else {
        const delta = e.deltaY > 0 ? -4 : 4;
        const maxScroll = Math.max(0, totalBeats - viewportBeatsRef.current + 4);
        setScrollBeat((prev) => Math.max(0, Math.min(maxScroll, prev + delta)));
      }
    };
    gl.domElement.addEventListener('wheel', handleWheel, { passive: false });
    return () => gl.domElement.removeEventListener('wheel', handleWheel);
  }, [gl.domElement, totalBeats, hScrollElRef, scrollBeatImperativeRef]);

  // Tool-specific cursor (+ grabbing when dragging)
  useEffect(() => {
    if (isDragging) {
      gl.domElement.style.cursor = 'grabbing';
      return;
    }
    const cursorMap: Record<string, string> = {
      select: 'default', addNote: 'cell', delete: 'crosshair',
      move: 'grab', keysound: 'pointer', bpm: 'cell', stop: 'cell',
    };
    gl.domElement.style.cursor = cursorMap[activeTool] || 'default';
  }, [activeTool, isDragging, gl.domElement]);

  // Keyboard navigation
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (isEditableEventTarget(e.target) || isKeyboardBlocked(keysInert)) return; // typing in a field, or a dialog owns the keys
      switch (e.key) {
        case 'PageUp': {
          e.preventDefault();
          const maxScroll = Math.max(0, totalBeats - viewportBeatsRef.current + 4);
          setScrollBeat((prev) => Math.min(maxScroll, prev + 16));
          break;
        }
        case 'PageDown': e.preventDefault(); setScrollBeat((prev) => Math.max(0, prev - 16)); break;
        case 'Home': e.preventDefault(); setScrollBeat(0); break;
        case 'End': {
          e.preventDefault();
          const maxScroll = Math.max(0, totalBeats - viewportBeatsRef.current + 4);
          setScrollBeat(maxScroll);
          break;
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [totalBeats, keysInert]);

  // Camera update
  const contentWidthRef = useRef(contentWidth);
  contentWidthRef.current = contentWidth;
  const viewContentWidthRef = useRef(viewContentWidth);
  viewContentWidthRef.current = viewContentWidth;

  // Priority -1: update the camera before the renderers' useFrame callbacks so
  // their camera-based viewport culling sees this frame's position (no lag).
  // Negative priorities do not take over R3F's render loop.
  useFrame(() => {
    const orthoCamera = camera as THREE.OrthographicCamera;
    if (size.width > 0 && viewContentWidthRef.current > 0) {
      const targetZoom = Math.min(size.width / viewContentWidthRef.current, 4);
      const diff = Math.abs(orthoCamera.zoom - targetZoom);
      if (diff > 0.001) {
        orthoCamera.zoom = diff < 0.01 ? targetZoom : THREE.MathUtils.lerp(orthoCamera.zoom, targetZoom, 0.15);
        orthoCamera.updateProjectionMatrix();
      }
    }
    const zoom = orthoCamera.zoom || 1;
    // Horizontal: content is centred on x = 0; the scrollbar offset pans from its left edge
    const halfOverflow = (contentWidthRef.current - size.width / zoom) / 2;
    camera.position.x = halfOverflow > 0
      ? Math.min(halfOverflow, -halfOverflow + (hScrollPanRef.current ?? 0) / zoom)
      : 0;
    const viewportHeight = size.height / zoom;
    viewportBeatsRef.current = viewportHeight / beatScaleRef.current;
    const effectiveScrollBeat = scrollBeatImperativeRef?.current ?? scrollBeatRef.current;
    const targetY = effectiveScrollBeat * beatScaleRef.current + viewportHeight / 2;
    camera.position.y = THREE.MathUtils.lerp(camera.position.y, targetY, 0.15);
    // Report initial beatScale once (first frame after mount)
    if (!initialBeatScaleReportedRef.current) {
      initialBeatScaleReportedRef.current = true;
      onBeatScaleChange?.(beatScaleRef.current);
    }
    // rAF debounce: if pendingBeatScaleRef is set, call onBeatScaleChange then clear
    if (pendingBeatScaleRef.current !== null) {
      onBeatScaleChange?.(pendingBeatScaleRef.current);
      pendingBeatScaleRef.current = null;
    }
  }, -1);

  // Coordinate conversion
  const _screenVec = useMemo(() => new THREE.Vector3(), []);
  const screenToWorld = useCallback(
    (screenX: number, screenY: number) => {
      const rect = gl.domElement.getBoundingClientRect();
      const x = ((screenX - rect.left) / rect.width) * 2 - 1;
      const y = -((screenY - rect.top) / rect.height) * 2 + 1;
      _screenVec.set(x, y, 0);
      _screenVec.unproject(camera);
      return { x: _screenVec.x, y: _screenVec.y };
    },
    [camera, gl.domElement, _screenVec]
  );

  // Shift key tracking for free move (snap bypass)
  // Track actual pointer position to avoid false hover events when camera lerps after scroll
  const lastPointerClientRef = useRef({ x: -1, y: -1 });

  const shiftHeldRef = useRef(false);
  // Re-evaluates the hover preview at the last pointer position; set below once
  // worldToLaneBeat exists. Lets a Shift press/release update the preview (and
  // its snap lock line) without moving the mouse.
  const refreshHoverRef = useRef<() => void>(() => {});
  useEffect(() => {
    const setShift = (held: boolean) => {
      if (shiftHeldRef.current === held) return;
      shiftHeldRef.current = held;
      refreshHoverRef.current();
    };
    const down = (e: KeyboardEvent) => { if (e.key === 'Shift') setShift(true); };
    const up = (e: KeyboardEvent) => { if (e.key === 'Shift') setShift(false); };
    // A Shift released while the window is unfocused (Alt+Tab, dialogs) never
    // fires keyup here, which left snapping silently off until Shift was tapped.
    const blur = () => setShift(false);
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    window.addEventListener('blur', blur);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
      window.removeEventListener('blur', blur);
    };
  }, []);

  const worldToLaneBeat = useCallback(
    (worldX: number, worldY: number) => {
      const relativeX = worldX - offsetX;
      let column: string | null = null;
      for (const lane of lanes) {
        if (relativeX >= lane.x && relativeX < lane.x + lane.width) { column = lane.id; break; }
      }
      const rawBeat = worldY / beatScale;
      // Snap 3-stage: snapEnabled OFF → free, Shift held → free, otherwise → grid snap
      const beat = (snapEnabled && !shiftHeldRef.current)
        ? snapBeatToMeasureGrid(rawBeat, gridSnap, timeSignatures, gridSnapOverrides)
        : rawBeat;
      return { column, beat };
    },
    [lanes, offsetX, beatScale, gridSnap, snapEnabled, timeSignatures, gridSnapOverrides]
  );

  /** Snapping is active right now (option on, Shift not held). */
  const isSnapping = () => snapEnabled && !shiftHeldRef.current;

  /** Shortest end of a long note drawn from `start` (one step of the drawn grid). */
  const lnMinEnd = useCallback(
    (start: number) => minLongNoteEnd(start, gridSnap, timeSignatures, gridSnapOverrides, 0, snapEnabled && !shiftHeldRef.current),
    [gridSnap, timeSignatures, gridSnapOverrides, snapEnabled]
  );

  /**
   * Note the drag was started on. The move is snapped so that THIS note lands
   * on the drawn grid; the others keep their offset from it. Snapping the
   * pointer and the press point separately moved the note by a grid-to-grid
   * delta, which put it between lines when the press point snapped to a
   * different line than the note, or the target measure has another grid.
   */
  const dragAnchorRef = useRef<{ beat: number; laneId: string } | null>(null);
  const dragBeatDelta = useCallback(
    (fromWorldY: number, toWorldY: number) => {
      const raw = (toWorldY - fromWorldY) / beatScale;
      const anchor = dragAnchorRef.current;
      if (!anchor || !(snapEnabled && !shiftHeldRef.current)) return raw;
      return snapBeatToMeasureGrid(anchor.beat + raw, gridSnap, timeSignatures, gridSnapOverrides) - anchor.beat;
    },
    [beatScale, snapEnabled, gridSnap, timeSignatures, gridSnapOverrides]
  );

  const lastHoverWorldRef = useRef<{ x: number; y: number } | null>(null);
  refreshHoverRef.current = () => {
    const world = lastHoverWorldRef.current;
    if (!world) return;
    const { column, beat } = worldToLaneBeat(world.x, world.y);
    setHoverPosition(column && beat >= 0
      ? { beat, column, snapped: snapEnabled && !shiftHeldRef.current }
      : null);
  };

  useEffect(() => {
    if (coordConverterRef) {
      coordConverterRef.current = {
        screenToWorldBeat: (clientX: number, clientY: number) => {
          const world = screenToWorld(clientX, clientY);
          const result = worldToLaneBeat(world.x, world.y);
          if (!result.column) return null;
          return { beat: result.beat, column: result.column };
        },
      };
    }
    return () => { if (coordConverterRef) coordConverterRef.current = null; };
  }, [coordConverterRef, screenToWorld, worldToLaneBeat]);

  // Keep size and totalBeats in refs for latest-value access in fitToChart
  const sizeRef = useRef(size);
  sizeRef.current = size;
  const totalBeatsZoomRef = useRef(totalBeats);
  totalBeatsZoomRef.current = totalBeats;

  useEffect(() => {
    if (!zoomControlRef) return;
    zoomControlRef.current = {
      zoomIn: () => {
        setBeatScale((prev) => {
          const n = Math.min(200, Math.round(prev * 1.3));
          pendingBeatScaleRef.current = n;
          return n;
        });
      },
      zoomOut: () => {
        setBeatScale((prev) => {
          const n = Math.max(2, Math.round(prev / 1.3));
          pendingBeatScaleRef.current = n;
          return n;
        });
      },
      zoomTo: (scale: number) => {
        const n = Math.max(2, Math.min(200, Math.round(scale)));
        setBeatScale(n);
        pendingBeatScaleRef.current = n;
      },
      fitToChart: () => {
        const ortho = camera as THREE.OrthographicCamera;
        const zoom = ortho.zoom || 1;
        const viewH = sizeRef.current.height / zoom;
        const tb = totalBeatsZoomRef.current;
        const n = tb > 0 ? Math.max(2, Math.min(200, Math.round(viewH / (tb * 1.1)))) : 20;
        setBeatScale(n);
        setScrollBeat(0);
        pendingBeatScaleRef.current = n;
      },
    };
    return () => { if (zoomControlRef) zoomControlRef.current = null; };
  }, [zoomControlRef, camera]);

  const worldToLaneRawBeat = useCallback(
    (worldX: number, worldY: number) => {
      const relativeX = worldX - offsetX;
      let column: string | null = null;
      for (const lane of lanes) {
        if (relativeX >= lane.x && relativeX < lane.x + lane.width) { column = lane.id; break; }
      }
      return { column, rawBeat: worldY / beatScale };
    },
    [lanes, offsetX, beatScale]
  );

  // Hit detection. Notes are drawn centred at beat * beatScale + noteHeight / 2,
  // so hit-tests compare that centre against the pointer with a tolerance of
  // the note's half-height (never under a few screen pixels at the current zoom).
  const hitTarget = useCallback(
    (worldX: number, worldY: number) => {
      const { column, rawBeat } = worldToLaneRawBeat(worldX, worldY);
      const zoom = (camera as THREE.OrthographicCamera).zoom || 1;
      return {
        column,
        centerBeat: rawBeat - noteHeight / 2 / beatScale,
        tolerance: noteHitHalfHeight(noteHeight, zoom) / beatScale,
      };
    },
    [worldToLaneRawBeat, camera, noteHeight, beatScale]
  );

  const findNoteAtPosition = useCallback(
    (worldX: number, worldY: number): EditableBMSNote | null => {
      const { column, centerBeat, tolerance } = hitTarget(worldX, worldY);
      if (!column) return null;
      const bgmLane = isBgmLaneId(column);
      const matches = (note: EditableBMSNote) => {
        // Skip notes on locked/hidden layers
        const noteLayer = (note.noteType || 'playable') as LayerKey;
        if (!isLayerInteractable(noteLayer, layerConfig)) return false;
        if (bgmLane) return note.noteType === 'bgm' && getBgmLaneId(note) === column;
        return note.column === column;
      };
      // Binary search: only notes whose head lies within the click tolerance are tested
      const head = findClosestNoteByBeat(sortedNotes, centerBeat, tolerance, matches);
      if (head || bgmLane) return head;
      // A long note can also be grabbed by its body
      return findLongNoteBodyAt(longNotes, centerBeat, matches);
    },
    [hitTarget, sortedNotes, longNotes, layerConfig]
  );

  /** Long note whose end cap is under the pointer, with its distance in beats. */
  const findLongNoteEndAtPosition = useCallback(
    (worldX: number, worldY: number): { note: EditableBMSNote; dist: number } | null => {
      const { column, centerBeat, tolerance } = hitTarget(worldX, worldY);
      if (!column || isBgmLaneId(column)) return null;
      return findClosestLongNoteEnd(longNotes, centerBeat, tolerance, (note) =>
        note.column === column && isLayerInteractable((note.noteType || 'playable') as LayerKey, layerConfig));
    },
    [hitTarget, longNotes, layerConfig]
  );

  /**
   * Short playable note whose top edge — its stretch handle — is under the
   * pointer: the upper part of the note plus the hit-box margin above it.
   */
  const findShortNoteTopAt = useCallback(
    (worldX: number, worldY: number): EditableBMSNote | null => {
      const { column } = worldToLaneRawBeat(worldX, worldY);
      if (!column || isBgmLaneId(column)) return null;
      const { above, below } = shortNoteHandleRange(noteHeight, (camera as THREE.OrthographicCamera).zoom || 1);
      // A note's top edge is at beat * beatScale + noteHeight
      const end = upperBoundByBeat(sortedNotes, (worldY - noteHeight + below) / beatScale);
      let best: EditableBMSNote | null = null;
      let bestDist = Infinity;
      for (let i = lowerBoundByBeat(sortedNotes, (worldY - noteHeight - above) / beatScale); i < end; i++) {
        const note = sortedNotes[i];
        if (note.endBeat !== undefined || note.column !== column || !canBeLongNote(note)) continue;
        if (!isLayerInteractable((note.noteType || 'playable') as LayerKey, layerConfig)) continue;
        const dist = Math.abs(worldY - (note.beat * beatScale + noteHeight));
        if (dist < bestDist) { best = note; bestDist = dist; }
      }
      return best;
    },
    [worldToLaneRawBeat, camera, noteHeight, sortedNotes, beatScale, layerConfig]
  );

  /**
   * What a press at this point grabs: a long note's end cap or a short note's
   * top edge (`resize` — drag to lengthen / shorten), otherwise a note to move.
   */
  const pressTargetAt = useCallback(
    (worldX: number, worldY: number): { note: EditableBMSNote; resize: boolean } | null => {
      const head = findNoteAtPosition(worldX, worldY);
      const { centerBeat } = hitTarget(worldX, worldY);
      const headDist = head ? Math.abs(head.beat - centerBeat) : Infinity;
      // Prefer the head when the pointer is closer to it (short long notes)
      const end = findLongNoteEndAtPosition(worldX, worldY);
      if (end && end.dist <= headDist) return { note: end.note, resize: true };
      const top = findShortNoteTopAt(worldX, worldY);
      // Another note drawn right under the pointer wins over a neighbour's handle
      const insideOtherHead = head !== null && top !== null && head.id !== top.id && headDist * beatScale <= noteHeight / 2;
      if (top && !insideOtherHead) return { note: top, resize: true };
      return head ? { note: head, resize: false } : null;
    },
    [findNoteAtPosition, hitTarget, findLongNoteEndAtPosition, findShortNoteTopAt, beatScale, noteHeight]
  );

  /**
   * Pointer down on a resize handle (long-note end cap, short-note top edge)
   * — or on any note when `anywhereOnNote` (Alt-drag / long-note tool) —
   * starts dragging that note's end. A short note dragged up becomes a long
   * note; a long note dragged back to its head becomes a short note.
   */
  const tryStartLongNoteResize = useCallback(
    (worldX: number, worldY: number, clientX: number, clientY: number, anywhereOnNote: boolean): boolean => {
      const press = pressTargetAt(worldX, worldY);
      let target = press?.resize ? press.note : null;
      if (!target && anywhereOnNote && press && canBeLongNote(press.note)) target = press.note;
      if (!target) return false;
      setResizing({ noteId: target.id, startEndBeat: target.endBeat ?? target.beat });
      setDragStart({ x: worldX, y: worldY });
      pressClientRef.current = { x: clientX, y: clientY };
      // Keep an existing multi-selection when the press lands on one of its notes
      if (!selectedNotes.has(target.id)) onNoteSelect([target.id]);
      return true;
    },
    [pressTargetAt, selectedNotes, onNoteSelect]
  );

  /**
   * Grid-snapped end beat for a resize with the end cap under the pointer, or
   * `undefined` when dragged back to the head (the note becomes a short note).
   */
  const resizeEndBeat = useCallback(
    (worldY: number, note: EditableBMSNote): number | undefined => {
      const rawEnd = (worldY - noteHeight / 2) / beatScale;
      const snapped = snapEnabled && !shiftHeldRef.current;
      const end = snapped
        ? snapBeatToMeasureGrid(rawEnd, gridSnap, timeSignatures, gridSnapOverrides)
        : rawEnd;
      // Shortest long note = one step of the grid drawn at the head
      const minEnd = minLongNoteEnd(note.beat, gridSnap, timeSignatures, gridSnapOverrides, 0, snapped);
      if (end < note.beat + (minEnd - note.beat) / 2) return undefined;
      return Math.max(end, minEnd);
    },
    [noteHeight, beatScale, snapEnabled, gridSnap, timeSignatures, gridSnapOverrides]
  );

  const findNotesInRect = useCallback(
    (x1: number, y1: number, x2: number, y2: number): string[] => {
      const minX = Math.min(x1, x2);
      const maxX = Math.max(x1, x2);
      const minBeat = (Math.min(y1, y2) - noteHeight / 2) / beatScale;
      const maxBeat = (Math.max(y1, y2) - noteHeight / 2) / beatScale;
      const ids: string[] = [];
      const end = upperBoundByBeat(sortedNotes, maxBeat);
      for (let i = lowerBoundByBeat(sortedNotes, minBeat); i < end; i++) {
        const note = sortedNotes[i];
        const laneId = note.noteType === 'bgm' ? getBgmLaneId(note) : note.column;
        const lane = laneId !== undefined ? laneMap.get(laneId) : undefined;
        if (!lane) continue;
        const noteX = offsetX + lane.x + lane.width / 2;
        if (noteX >= minX && noteX <= maxX) ids.push(note.id);
      }
      return ids;
    },
    [sortedNotes, laneMap, offsetX, beatScale, noteHeight]
  );

  /**
   * Pointer position a note drag uses, with `dragAxisLock` applied: the locked
   * coordinate stays at the press point, so the notes keep their timing
   * (horizontal) or lane (vertical).
   */
  const constrainDragPoint = useCallback(
    (world: { x: number; y: number }, clientX: number, clientY: number) => {
      if (!dragStart || dragAxisLock === 'free') return world;
      let axis: 'x' | 'y' | null = dragAxisLock === 'horizontal' ? 'x' : dragAxisLock === 'vertical' ? 'y' : dragAxisRef.current;
      if (axis === null) {
        const dx = Math.abs(clientX - pressClientRef.current.x);
        const dy = Math.abs(clientY - pressClientRef.current.y);
        if (Math.max(dx, dy) < DRAG_THRESHOLD_PX) return { x: dragStart.x, y: dragStart.y };
        axis = dx > dy ? 'x' : 'y';
        dragAxisRef.current = axis;
      }
      return axis === 'x' ? { x: world.x, y: dragStart.y } : { x: dragStart.x, y: world.y };
    },
    [dragStart, dragAxisLock]
  );

  // Event handlers
  const handlePointerMove = useCallback(
    (e: ThreeEvent<PointerEvent>) => {
      const { clientX, clientY } = e.nativeEvent;
      // The pointer event knows the real Shift state; trust it over key tracking
      shiftHeldRef.current = e.nativeEvent.shiftKey;
      const pointerActuallyMoved =
        clientX !== lastPointerClientRef.current.x || clientY !== lastPointerClientRef.current.y;
      lastPointerClientRef.current = { x: clientX, y: clientY };

      const world = screenToWorld(clientX, clientY);
      const { column, beat } = worldToLaneBeat(world.x, world.y);

      lastHoverWorldRef.current = { x: world.x, y: world.y };
      if (column && beat >= 0) setHoverPosition({ beat, column, snapped: snapEnabled && !shiftHeldRef.current });
      else setHoverPosition(null);

      const idle = !isDragging && !rubberBand && !resizing && !lnDragCreate;
      const showsPressCursor = idle && (activeTool === 'select' || activeTool === 'move');
      if ((onNoteHover || showsPressCursor) && pointerActuallyMoved && !scrollSuppressRef.current) {
        const hoveredNote = findNoteAtPosition(world.x, world.y);
        onNoteHover?.(hoveredNote?.keysound && hoveredNote.keysound !== '00' ? hoveredNote.keysound : null);
        // Show what a press would do: stretch / shrink (note end) or move
        if (showsPressCursor) {
          const press = pressTargetAt(world.x, world.y);
          gl.domElement.style.cursor = press?.resize ? 'ns-resize' : press ? 'grab' : (activeTool === 'move' ? 'grab' : 'default');
        }
      }

      if (rubberBand) {
        // Clamp Y to [0, totalHeight] so rubber band stays within the chart (doesn't bleed into status bar)
        const clampedY = Math.max(0, Math.min(totalHeight, world.y));
        setRubberBand((prev) => prev ? { ...prev, endX: world.x, endY: clampedY } : null);
      }

      if (resizing && dragStart) {
        const note = notes.find((n) => n.id === resizing.noteId);
        if (note) setDragDelta({ beatDelta: (resizeEndBeat(world.y, note) ?? note.beat) - resizing.startEndBeat, columnDelta: 0 });
      }

      if (isDragging && dragStart && (activeTool === 'move' || activeTool === 'select')) {
        const target = constrainDragPoint(world, clientX, clientY);
        const { column: dragColumn } = worldToLaneBeat(target.x, target.y);
        const beatDelta = dragBeatDelta(dragStart.y, target.y);
        const startLaneIdx = lanes.findIndex((l) => { const relX = dragStart.x - offsetX; return relX >= l.x && relX < l.x + l.width; });
        const endLaneIdx = lanes.findIndex((l) => l.id === dragColumn);
        const columnDelta = endLaneIdx >= 0 && startLaneIdx >= 0 ? endLaneIdx - startLaneIdx : 0;
        setDragDelta({ beatDelta, columnDelta });
      }

      // LN drag creation: update endBeat as user drags
      if (lnDragCreate && dragStart) {
        const minEnd = lnMinEnd(lnDragCreate.startBeat);
        setLnDragCreate((prev) => prev ? { ...prev, currentEndBeat: Math.max(beat, minEnd) } : null);
      }

      // Snap guideline: find nearest existing note beat in same column (viewport only)
      // Grid snapping decides the position, so a "nearest note" line would
      // point at a row the note does not go to. Show it for free placement only.
      if (column && !isSnapping() && (activeTool === 'addNote' || activeTool === 'move' || (activeTool === 'select' && isDragging))) {
        const rawBeat = world.y / beatScale;
        const tolerance = 16 / beatScale; // 16px snap range
        let nearest: number | null = null;
        let nearestDist = tolerance;
        // Binary search: only notes within the snap tolerance of the pointer
        const end = upperBoundByBeat(sortedNotes, rawBeat + tolerance);
        for (let i = lowerBoundByBeat(sortedNotes, rawBeat - tolerance); i < end; i++) {
          const n = sortedNotes[i];
          if (n.column !== column && n.noteType !== 'bgm') continue;
          const dist = Math.abs(n.beat - rawBeat);
          if (dist < nearestDist && dist > 0.001) {
            nearestDist = dist;
            nearest = n.beat;
          }
        }
        setSnapGuideBeat(nearest);
      } else {
        setSnapGuideBeat(null);
      }
    },
    [screenToWorld, worldToLaneBeat, isDragging, dragStart, rubberBand, activeTool, lanes, offsetX, resizing, notes, sortedNotes, beatScale, gridSnap, totalHeight, onNoteHover, findNoteAtPosition, pressTargetAt, resizeEndBeat, gl.domElement, lnDragCreate, constrainDragPoint, snapEnabled, dragBeatDelta, lnMinEnd]
  );

  const handlePointerDown = useCallback(
    (e: ThreeEvent<PointerEvent>) => {
      e.stopPropagation();
      shiftHeldRef.current = e.nativeEvent.shiftKey;
      pointerUpProcessedRef.current = false;
      const world = screenToWorld(e.nativeEvent.clientX, e.nativeEvent.clientY);
      const { column, beat } = worldToLaneBeat(world.x, world.y);
      if (!column || beat < 0 || beat > totalBeats) return;
      const { clientX, clientY } = e.nativeEvent;
      if (e.nativeEvent.button === 2) {
        // Right-click on an unselected note selects it so the context menu acts on it
        const clickedNote = findNoteAtPosition(world.x, world.y);
        if (clickedNote && !selectedNotes.has(clickedNote.id)) onNoteSelect([clickedNote.id]);
        return;
      }
      const startNoteDrag = (ids: string[], anchor: EditableBMSNote) => {
        dragNoteIdsRef.current = ids;
        dragAnchorRef.current = { beat: anchor.beat, laneId: anchor.column ?? getBgmLaneId(anchor) };
        pressClientRef.current = { x: clientX, y: clientY };
        dragAxisRef.current = null;
        setIsDragging(true);
        setDragStart({ x: world.x, y: world.y });
      };

      switch (activeTool) {
        case 'select': {
          // Note end (LN end cap / short-note top edge) → lengthen / shorten;
          // Alt+drag anywhere on a short note stretches it too. Ctrl+click only toggles selection.
          const additive = e.nativeEvent.ctrlKey || e.nativeEvent.metaKey;
          if (!additive && tryStartLongNoteResize(world.x, world.y, clientX, clientY, e.nativeEvent.altKey)) break;
          const clickedNote = findNoteAtPosition(world.x, world.y);
          if (clickedNote) {
            if (e.nativeEvent.ctrlKey || e.nativeEvent.metaKey) {
              onNoteSelect([clickedNote.id], true);
            } else if (selectedNotes.has(clickedNote.id)) {
              // DAW-style: dragging a selected note moves the whole selection
              startNoteDrag(Array.from(selectedNotes), clickedNote);
            } else {
              // Press on an unselected note selects it and can drag it right away
              onNoteSelect([clickedNote.id]);
              startNoteDrag([clickedNote.id], clickedNote);
            }
          } else {
            // Double-click empty space → edit nearby stop/bpm event
            const now = performance.now();
            const last = lastClickRef.current;
            const isDblClick = now - last.time < 350 && Math.abs(world.x - last.x) < 10 && Math.abs(world.y - last.y) < 10;
            lastClickRef.current = { time: now, x: world.x, y: world.y };

            if (isDblClick) {
              const rawBeat = world.y / beatScale;
              const tol = 8 / beatScale;
              const existingStop = stopEvents?.find((s) => Math.abs(measureFractionToBeat(s.measure, s.fraction, timeSignatures) - rawBeat) < tol);
              if (existingStop && onStopEditRequest) { onStopEditRequest(existingStop); break; }
              const existingBpm = bpmChanges?.find((c) => Math.abs(measureFractionToBeat(c.measure, c.fraction, timeSignatures) - rawBeat) < tol);
              if (existingBpm && onBpmEditRequest) { onBpmEditRequest(existingBpm); break; }
            }

            if (!e.nativeEvent.ctrlKey && !e.nativeEvent.metaKey) onNoteSelect([]);
            setRubberBand({ startX: world.x, startY: world.y, endX: world.x, endY: world.y });
          }
          break;
        }
        case 'addNote': {
          const isBgm = isBgmLaneId(column) || selectedNoteType === 'bgm';
          const isLN = !isBgm && selectedNoteType === 'longNote';
          // Long-note tool on an existing note: drag its end (a short note becomes a long note)
          if (isLN && tryStartLongNoteResize(world.x, world.y, clientX, clientY, true)) break;
          if (isLN) {
            // Start LN drag creation — finalized on pointerUp
            setLnDragCreate({ startBeat: beat, column, currentEndBeat: lnMinEnd(beat) });
            setDragStart({ x: world.x, y: world.y });
          } else {
            // measure/fraction are recalculated tick-based in store.addNote
            const noteType: NoteType = isBgm ? 'bgm' : (selectedNoteType as NoteType);
            const bgmChannel = isBgmLaneId(column) ? bgmLaneIdToChannel(column) : undefined;
            onNoteAdd({
              beat, measure: 0, fraction: 0,
              tick: Math.round(beat * 960),
              column: isBgm ? undefined : column,
              keysound: currentKeysound,
              noteType,
              channel: '',
              bgmChannel,
            });
          }
          break;
        }
        case 'delete': {
          const clickedNote = findNoteAtPosition(world.x, world.y);
          if (clickedNote) {
            onNoteDelete([clickedNote.id]);
          } else if (stopEvents && onStopDelete) {
            const rawBeat = world.y / beatScale;
            const stopClickTolerance = 8 / beatScale;
            const existingStop = stopEvents.find((s) => Math.abs(measureFractionToBeat(s.measure, s.fraction, timeSignatures) - rawBeat) < stopClickTolerance);
            if (existingStop) onStopDelete(existingStop);
          }
          break;
        }
        case 'move': {
          // Note end (LN end cap / short-note top edge) → stretch or shrink
          if (tryStartLongNoteResize(world.x, world.y, clientX, clientY, e.nativeEvent.altKey)) break;
          const clickedNote = findNoteAtPosition(world.x, world.y);
          if (clickedNote) {
            if (selectedNotes.has(clickedNote.id)) {
              startNoteDrag(Array.from(selectedNotes), clickedNote);
            } else {
              onNoteSelect([clickedNote.id]);
              startNoteDrag([clickedNote.id], clickedNote);
            }
          }
          break;
        }
        case 'keysound': {
          const clickedNote = findNoteAtPosition(world.x, world.y);
          if (clickedNote && onKeysoundAssign) onKeysoundAssign(clickedNote.id, currentKeysound);
          break;
        }
        case 'bpm': {
          const rawBeat = world.y / beatScale;
          const clickTolerance = 2 / beatScale;
          const existingBpm = bpmChanges?.find((c) => Math.abs(measureFractionToBeat(c.measure, c.fraction, timeSignatures) - rawBeat) < clickTolerance);
          if (existingBpm && onBpmEditRequest) onBpmEditRequest(existingBpm);
          else if (onBpmRequest) onBpmRequest(beat);
          else if (onBpmChange) onBpmChange(beat, baseBpm || 120);
          break;
        }
        case 'stop': {
          const rawBeat = world.y / beatScale;
          const stopClickTolerance = 8 / beatScale;
          const existingStop = stopEvents?.find((s) => Math.abs(measureFractionToBeat(s.measure, s.fraction, timeSignatures) - rawBeat) < stopClickTolerance);
          if (existingStop && onStopEditRequest) onStopEditRequest(existingStop);
          else if (onStopRequest) onStopRequest(beat);
          break;
        }
      }
    },
    [activeTool, screenToWorld, worldToLaneBeat, findNoteAtPosition, tryStartLongNoteResize, selectedNotes, selectedNoteType, currentKeysound, baseBpm, beatScale, totalBeats, gridSnap, bpmChanges, onNoteAdd, onNoteDelete, onNoteSelect, onBpmChange, onBpmRequest, onBpmEditRequest, onStopRequest, onStopEditRequest, onStopDelete, stopEvents, onKeysoundAssign, lnMinEnd, timeSignatures]
  );

  // Pointer released outside the canvas: the R3F group never sees the
  // pointerup, so the drag / rubber-band / LN-create / resize state would
  // stick until the next click completed the stale gesture. Cancel it here.
  const gestureActive = isDragging || rubberBand !== null || lnDragCreate !== null || resizing !== null;
  useEffect(() => {
    if (!gestureActive) return;
    const cancelGesture = () => {
      if (pointerUpProcessedRef.current) return; // handled inside the canvas
      pointerUpProcessedRef.current = true;
      setIsDragging(false);
      setDragStart(null);
      setDragDelta(null);
      setRubberBand(null);
      setLnDragCreate(null);
      setResizing(null);
    };
    window.addEventListener('pointerup', cancelGesture);
    window.addEventListener('pointercancel', cancelGesture);
    return () => {
      window.removeEventListener('pointerup', cancelGesture);
      window.removeEventListener('pointercancel', cancelGesture);
    };
  }, [gestureActive]);

  const handlePointerUp = useCallback(
    (e: ThreeEvent<PointerEvent>) => {
      e.stopPropagation();
      shiftHeldRef.current = e.nativeEvent.shiftKey;
      if (pointerUpProcessedRef.current) return;
      pointerUpProcessedRef.current = true;

      // LN drag creation finalize
      if (lnDragCreate) {
        const { startBeat, column: lnColumn, currentEndBeat } = lnDragCreate;
        const minEnd = lnMinEnd(startBeat);
        const finalEndBeat = Math.max(currentEndBeat, minEnd);
        onNoteAdd({
          beat: startBeat, measure: 0, fraction: 0,
          tick: Math.round(startBeat * 960),
          endTick: Math.round(finalEndBeat * 960),
          column: lnColumn,
          keysound: currentKeysound,
          noteType: 'playable',
          channel: '',
          endBeat: finalEndBeat,
        });
        setLnDragCreate(null);
        setDragStart(null);
        return;
      }

      const { clientX, clientY } = e.nativeEvent;
      const pointerTravel = Math.hypot(clientX - pressClientRef.current.x, clientY - pressClientRef.current.y);

      if (resizing) {
        if (onNoteUpdate && pointerTravel >= DRAG_THRESHOLD_PX) {
          const world = screenToWorld(clientX, clientY);
          const note = notes.find((n) => n.id === resizing.noteId);
          if (note) {
            const newEndBeat = resizeEndBeat(world.y, note);
            if (newEndBeat === undefined) {
              // Dragged back to its head: the long note becomes a short note
              if (note.endBeat !== undefined) {
                onNoteUpdate(resizing.noteId, { endBeat: undefined, endTick: undefined, endMeasure: undefined, endFraction: undefined });
              }
            } else if (note.endBeat === undefined || Math.abs(newEndBeat - note.endBeat) > 0.001) {
              onNoteUpdate(resizing.noteId, { endBeat: newEndBeat });
            }
          }
        }
        setResizing(null); setDragStart(null); setDragDelta(null);
        return;
      }

      if (rubberBand) {
        const { startX, startY, endX, endY } = rubberBand;
        if (Math.abs(endX - startX) > 3 || Math.abs(endY - startY) > 3) {
          const noteIds = findNotesInRect(startX, startY, endX, endY);
          onNoteSelect(noteIds, e.nativeEvent.ctrlKey || e.nativeEvent.metaKey);
        }
        setRubberBand(null);
        return;
      }

      const dragIds = dragNoteIdsRef.current;
      // Below the drag threshold the press was just a click (selection only)
      if (isDragging && dragStart && dragIds.length > 0 && pointerTravel >= DRAG_THRESHOLD_PX) {
        const world = constrainDragPoint(screenToWorld(clientX, clientY), clientX, clientY);
        const { column: newColumn } = worldToLaneBeat(world.x, world.y);
        const { column: startColumn } = worldToLaneBeat(dragStart.x, dragStart.y);
        if (newColumn && startColumn) {
          const startIsBgm = isBgmLaneId(startColumn);
          const endIsBgm = isBgmLaneId(newColumn);

          if (!startIsBgm && endIsBgm) {
            // Playable → BGM: convert note type (beat shift only, no column delta)
            const beatDelta = dragBeatDelta(dragStart.y, world.y);
            if (Math.abs(beatDelta) > 0.01) {
              onNoteMove(dragIds, { beat: beatDelta }, gridSnap);
            }
            // Change type to BGM with target channel
            const targetChannel = bgmLaneIdToChannel(newColumn);
            if (onNotesConvert) {
              // One batched call (single undo step); the host spreads notes over distinct channels
              onNotesConvert(dragIds, { kind: 'bgm', channel: targetChannel });
            } else {
              for (const noteId of dragIds) {
                onNoteUpdate?.(noteId, { noteType: 'bgm', column: undefined, bgmChannel: targetChannel });
              }
            }
          } else if (startIsBgm && !endIsBgm) {
            // BGM → Playable: convert note type
            const beatDelta = dragBeatDelta(dragStart.y, world.y);
            if (Math.abs(beatDelta) > 0.01) {
              onNoteMove(dragIds, { beat: beatDelta }, gridSnap);
            }
            if (onNotesConvert) {
              // One batched call (single undo step); the host spreads notes over distinct columns
              onNotesConvert(dragIds, { kind: 'playable', column: newColumn });
            } else {
              for (const noteId of dragIds) {
                onNoteUpdate?.(noteId, { noteType: 'playable', column: newColumn, bgmChannel: undefined });
              }
            }
          } else {
            // Normal move within same type
            const beatDelta = dragBeatDelta(dragStart.y, world.y);
            const startLaneIdx = lanes.findIndex((l) => l.id === startColumn);
            const endLaneIdx = lanes.findIndex((l) => l.id === newColumn);
            const colDelta = endLaneIdx - startLaneIdx;
            if (Math.abs(beatDelta) > 0.01 || colDelta !== 0) {
              onNoteMove(dragIds, { beat: beatDelta, columnDelta: colDelta !== 0 ? colDelta : undefined }, gridSnap);
            }
          }
        }
      }

      setIsDragging(false); setDragStart(null); setDragDelta(null);
    },
    [isDragging, dragStart, screenToWorld, worldToLaneBeat, onNoteMove, onNoteUpdate, onNotesConvert, rubberBand, resizing, notes, gridSnap, findNotesInRect, onNoteSelect, lanes, lnDragCreate, currentKeysound, onNoteAdd, resizeEndBeat, constrainDragPoint, dragBeatDelta, lnMinEnd]
  );

  // While dragging notes, drawing a long note or moving its end: mark the grid
  // line the result locks to (same white line as the add-note hover preview).
  const laneLockLine = (laneId: string | undefined, beat: number) => {
    const lane = laneId ? lanes.find((l) => l.id === laneId) : undefined;
    if (!lane) return null;
    return <SnapLockLine x={offsetX + lane.x + lane.width / 2} y={beat * beatScale} width={lane.width} />;
  };
  let gestureLockLine: React.ReactNode = null;
  if (isSnapping()) {
    if (lnDragCreate) {
      gestureLockLine = laneLockLine(lnDragCreate.column, lnDragCreate.currentEndBeat);
    } else if (resizing && dragDelta) {
      const note = notes.find((n) => n.id === resizing.noteId);
      if (note) gestureLockLine = laneLockLine(note.column ?? getBgmLaneId(note), resizing.startEndBeat + dragDelta.beatDelta);
    } else if (isDragging && dragDelta && dragAnchorRef.current) {
      const anchor = dragAnchorRef.current;
      const idx = lanes.findIndex((l) => l.id === anchor.laneId);
      const target = idx >= 0 ? lanes[idx + (dragDelta.columnDelta ?? 0)] : undefined;
      gestureLockLine = laneLockLine(target?.id ?? anchor.laneId, anchor.beat + dragDelta.beatDelta);
    }
  }

  return (
    <group onPointerMove={handlePointerMove} onPointerDown={handlePointerDown} onPointerUp={handlePointerUp}>
      <mesh position={[0, totalHeight / 2, -10]}>
        <planeGeometry args={[totalWidth + 100, totalHeight + 100]} />
        <meshBasicMaterial color="#0a0a1a" transparent opacity={0.01} />
      </mesh>
      <LanesRenderer lanes={lanes} totalHeight={totalHeight} keyMode={keyMode} />
      <CurrentMeasureHighlight currentBeat={scrollBeat} totalWidth={totalWidth} beatScale={beatScale} timeSignatures={timeSignatures} />
      <MeasureLinesRenderer totalBeats={totalBeats} beatScale={beatScale} totalWidth={totalWidth} gridSnap={gridSnap} scrollBeat={scrollBeat} viewportBeats={viewportBeats} timeSignatures={timeSignatures} gridSnapOverrides={gridSnapOverrides} />
      <NotesRenderer notes={notes} lanes={lanes} beatScale={beatScale} selectedNotes={selectedNotes} offsetX={offsetX} scrollBeat={scrollBeat} viewportBeats={viewportBeats} scrollBeatImperativeRef={scrollBeatImperativeRef} layerConfig={layerConfig} highlightKeysound={highlightKeysound} customColors={customColors} />
      {activeTool === 'addNote' && !lnDragCreate && hoverPosition && (
        <HoverPreview beat={hoverPosition.beat} column={hoverPosition.column} lanes={lanes} beatScale={beatScale} offsetX={offsetX} isSilent={currentKeysound === '00'} isLongNote={selectedNoteType === 'longNote'} snapped={hoverPosition.snapped} />
      )}
      {/* Stop/BPM tool hover line preview */}
      {(activeTool === 'stop' || activeTool === 'bpm') && hoverPosition && (
        <mesh position={[0, hoverPosition.beat * beatScale, 6]}>
          <planeGeometry args={[totalWidth + 20, 1.5]} />
          <meshBasicMaterial color={activeTool === 'stop' ? '#ff4444' : '#44aaff'} transparent opacity={0.6} />
        </mesh>
      )}
      {(activeTool === 'stop' || activeTool === 'bpm') && hoverPosition?.snapped && (
        <SnapLockLine x={0} y={hoverPosition.beat * beatScale} width={totalWidth} />
      )}
      {gestureLockLine}
      {/* Snap guideline — horizontal line at nearest note beat */}
      {snapGuideBeat !== null && (
        <mesh position={[0, snapGuideBeat * beatScale, 6]}>
          <planeGeometry args={[totalWidth + 20, 1]} />
          <meshBasicMaterial color="#44ff88" transparent opacity={0.4} />
        </mesh>
      )}
      {rubberBand && <RubberBandRect startX={rubberBand.startX} startY={rubberBand.startY} endX={rubberBand.endX} endY={rubberBand.endY} />}
      {lnDragCreate && (() => {
        const lane = lanes.find((l) => l.id === lnDragCreate.column);
        if (!lane) return null;
        return (
          <LongNotePreview
            x={offsetX + lane.x + lane.width / 2} width={lane.width - 2} noteHeight={noteHeight} color={lane.color}
            startY={lnDragCreate.startBeat * beatScale + noteHeight / 2}
            endY={lnDragCreate.currentEndBeat * beatScale + noteHeight / 2}
          />
        );
      })()}
      {resizing && dragDelta && (() => {
        const note = notes.find((n) => n.id === resizing.noteId);
        const lane = note?.column !== undefined ? laneMap.get(note.column) : undefined;
        if (!note || !lane) return null;
        return (
          <LongNotePreview
            x={offsetX + lane.x + lane.width / 2} width={lane.width - 2} noteHeight={noteHeight} color={lane.color}
            startY={note.beat * beatScale + noteHeight / 2}
            endY={(resizing.startEndBeat + dragDelta.beatDelta) * beatScale + noteHeight / 2}
          />
        );
      })()}
      {isDragging && dragDelta && selectedNotes.size > 0 && (
        <DragGhostNotes notes={notes} selectedNotes={selectedNotes} lanes={lanes} beatScale={beatScale} offsetX={offsetX} beatDelta={dragDelta.beatDelta} columnDelta={dragDelta.columnDelta} />
      )}
      {bpmChanges && <BpmMarkersRenderer bpmChanges={bpmChanges} beatScale={beatScale} totalWidth={totalWidth} scrollBeat={scrollBeat} viewportBeats={viewportBeats} timeSignatures={timeSignatures} />}
      {stopEvents && stopEvents.length > 0 && <StopMarkersRenderer stopEvents={stopEvents} beatScale={beatScale} totalWidth={totalWidth} scrollBeat={scrollBeat} viewportBeats={viewportBeats} timeSignatures={timeSignatures} />}
      {scrollBeatImperativeRef && (
        <>
          <EditorJudgmentLine scrollBeatImperativeRef={scrollBeatImperativeRef} beatScale={beatScale} totalWidth={totalWidth} />
          <NotePassEffect scrollBeatImperativeRef={scrollBeatImperativeRef} notes={notes} lanes={lanes} beatScale={beatScale} offsetX={offsetX} />
        </>
      )}
    </group>
  );
}

/** Main NoteChartEditor component */
export const NoteChartEditor = React.memo(function NoteChartEditor({
  notes, keyMode, totalBeats, height = 600, beatScale = 20, className, keysInert = false,
  activeTool, gridSnap, snapEnabled, gridSnapOverrides, layerConfig, selectedNotes, selectedNoteType, currentKeysound,
  bpmChanges, stopEvents, baseBpm = 120, timeSignatures,
  bgmChannelCount, bgmLanesInView, dragAxisLock,
  onNoteAdd, onNoteDelete, onNoteMove, onNoteSelect, onNoteUpdate, onNotesConvert,
  onBpmChange, onBpmRequest, onBpmEditRequest, onStopRequest, onStopEditRequest, onStopDelete,
  onKeysoundAssign, onDropKeysound, onNoteHover,
  highlightKeysound,
  scrollToBeat, onScrollChange, scrollBeatImperativeRef,
  noteHeight: noteHeightProp = DEFAULT_NOTE_HEIGHT,
  zoomControlRef, onBeatScaleChange,
  customColors,
}: NoteChartEditorProps) {
  const coordConverterRef = useRef<CoordConverter | null>(null);
  // Horizontal scrolling when the lanes are wider than the view
  const hScrollElRef = useRef<HTMLDivElement | null>(null);
  const hScrollPanRef = useRef(0);
  const [hScroll, setHScroll] = useState<HScrollMetrics>({ contentPx: 0, viewPx: 0 });
  const handleHScrollMetrics = useCallback((m: HScrollMetrics) => {
    setHScroll((prev) => (prev.contentPx === m.contentPx && prev.viewPx === m.viewPx ? prev : m));
  }, []);
  const hOverflow = hScroll.viewPx > 0 && hScroll.contentPx > hScroll.viewPx + 1;
  useEffect(() => {
    if (!hOverflow) hScrollPanRef.current = 0;
  }, [hOverflow]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (isEditableEventTarget(e.target) || isKeyboardBlocked(keysInert)) return; // Delete inside an input edits text, not notes
      if (e.key === 'Delete' && selectedNotes.size > 0) {
        e.preventDefault();
        onNoteDelete(Array.from(selectedNotes));
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [selectedNotes, onNoteDelete, keysInert]);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    if (e.dataTransfer.types.includes('application/x-keysound-id')) {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    }
  }, []);

  const handleDrop = useCallback((e: React.DragEvent) => {
    const keysoundId = e.dataTransfer.getData('application/x-keysound-id');
    if (!keysoundId || !onDropKeysound) return;
    e.preventDefault();
    const converter = coordConverterRef.current;
    if (!converter) return;
    const result = converter.screenToWorldBeat(e.clientX, e.clientY);
    if (!result || !result.column) return;
    onDropKeysound(keysoundId, result.beat, result.column);
  }, [onDropKeysound]);

  return (
    <div className={cn('relative flex flex-col bg-background h-full', className)} onDragOver={handleDragOver} onDrop={handleDrop}>
      <Canvas
        style={{ height, minHeight: 0 }}
        orthographic
        camera={{ zoom: 1, position: [0, 0, 100], near: 0.1, far: 1000 }}
        gl={{ antialias: false }}
        resize={{ debounce: 16 }}
      >
        <NoteHeightContext.Provider value={noteHeightProp}>
        <color attach="background" args={[customColors?.background ?? '#0a0a1a']} />
        <EditorCanvas
          keysInert={keysInert}
          notes={notes} keyMode={keyMode} totalBeats={totalBeats} beatScale={beatScale}
          activeTool={activeTool} gridSnap={gridSnap} snapEnabled={snapEnabled} gridSnapOverrides={gridSnapOverrides} layerConfig={layerConfig} selectedNotes={selectedNotes}
          selectedNoteType={selectedNoteType} currentKeysound={currentKeysound}
          bpmChanges={bpmChanges} stopEvents={stopEvents} baseBpm={baseBpm} timeSignatures={timeSignatures}
          onNoteAdd={onNoteAdd} onNoteDelete={onNoteDelete} onNoteMove={onNoteMove}
          onNoteSelect={onNoteSelect} onNoteUpdate={onNoteUpdate} onNotesConvert={onNotesConvert}
          onBpmChange={onBpmChange} onBpmRequest={onBpmRequest} onBpmEditRequest={onBpmEditRequest}
          onStopRequest={onStopRequest} onStopEditRequest={onStopEditRequest} onStopDelete={onStopDelete}
          onKeysoundAssign={onKeysoundAssign} onDropKeysound={onDropKeysound} onNoteHover={onNoteHover}
          highlightKeysound={highlightKeysound}
          bgmChannelCount={bgmChannelCount} bgmLanesInView={bgmLanesInView} dragAxisLock={dragAxisLock}
          hScrollElRef={hScrollElRef} hScrollPanRef={hScrollPanRef} onHScrollMetrics={handleHScrollMetrics}
          scrollToBeat={scrollToBeat} onScrollChange={onScrollChange}
          coordConverterRef={coordConverterRef} scrollBeatImperativeRef={scrollBeatImperativeRef}
          zoomControlRef={zoomControlRef} onBeatScaleChange={onBeatScaleChange}
          customColors={customColors}
        />
        </NoteHeightContext.Provider>
      </Canvas>
      {hOverflow && (
        <div
          ref={hScrollElRef}
          data-testid="editor-hscroll"
          className="absolute left-0 right-0 bottom-0 overflow-x-auto overflow-y-hidden bg-black/40"
          style={{ height: H_SCROLLBAR_PX }}
          onScroll={(e) => { hScrollPanRef.current = e.currentTarget.scrollLeft; }}
        >
          <div style={{ width: hScroll.contentPx, height: 1 }} />
        </div>
      )}
    </div>
  );
});

export default NoteChartEditor;
