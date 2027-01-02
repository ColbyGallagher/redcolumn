export * from './model';
export {
  badgeCountSymbol,
  canBeCountSymbol,
  COUNT_SHAPE_OPTIONS,
  COUNT_STYLE_BSI,
  COUNT_STYLE_FROM_PDF,
  COUNT_STYLE_TO_PDF,
  COUNT_SYMBOL_BUDGET,
  COUNT_SYMBOL_REF,
  COUNT_SYMBOL_SIDES,
  countSymbolImageBox,
  countSymbolKey,
  isCustomCount,
  documentCountSymbols,
  imageCountSymbol,
  MAX_COUNT_SYMBOL_SIDE,
  sameCountSymbol,
  symbolFromMarkups,
  symbolFromStamp,
  type BadgeFrame,
  type BadgeSymbolOptions,
  type CountSymbol,
} from './countSymbol';
export { TYPE_INFO, type MarkupTypeInfo } from './types';
export * from './style';
export { lineArt, lineStyleFonts, lineStyleHasText, lineStyleReach, readLineStyle, styledParts, type ArtText, type CustomLine, type LineArt, type TextMeasure } from './lineStyle';
export { documentLineStyles, parseBlx, setTitle, type LineSet } from './lineSet';
export { DEFAULT_LINE_SETS } from './defaultLines';
export { DRAFT_COMPONENT_KINDS, draftProblem, fromDraft, newComponent, toDraft, uniqueName, type DraftComponent, type DraftLine, type LineStyleDraft, type SymbolPoint, type SymbolPointType } from './lineStyleEdit';
export { parseBhx, type HatchSet } from './hatchSet';
export { applyBookmarkTemplate, DEFAULT_BOOKMARK_TEMPLATE, parseBookmarkTemplate, sheetSeries, type BookmarkTemplate, type BookmarkTemplateNode, type TemplatePage } from './bookmarkTemplate';
export { categoriesToXml, parseCategoriesXml, type RevuCategory, type RevuCategorySet } from './setCategories';
export { parseBpx, type BpxColumn, type BpxCustomColumn, type BpxProfile } from './bpx';
export * from './columns';
export { markEditedLinks, remapLinkColumns, sameFieldValue, sanitizeFieldLinks, withoutLinksTo } from './fieldLinks';
export * from './assemblies';
export * from './portals';
export { applyTransform, canClip, clipMarkup, composeTransforms, invertTransform, isIdentity, transformScale, transformTurn, twoPointTransform, IDENTITY_TRANSFORM, type PortalTransform } from './portalGeometry';
export * from './aiReview';
export * from './aiGrouping';
export * from './estimating';
export { AI_LINK, IMPORT_VERSION, MarkupStore, plainMarkupPersistence, setMarkupPersistence, type MarkupPersistence, type MarkupPersistenceFactory, type ImportedExtras, type LinkStatus, type PageClip, type StoredLink, type StoredStitchGroup, type StoredMatchLine, type StoredManualStitch } from './store';
export { planAdd, planFollowConnectors, planRemove, planUpdate, type AddContext, type AddPlan, type EditContext, type EditPlan, type FollowConnectorsContext, type MarkupLookup, type MarkupPatch, type RemoveContext, type UpdateContext } from './editing';
export type { Actor, AiReviewFacet, DocumentSetup, EditorContext, FileStepFacet, GeoFacet, ImportFacet, LinkFacet, MarkupDocument, PortalAlignFacet, PortalFacet, ReplyFacet, StitchFacet, TakeoffFacet, UndoResult, YjsFacet } from './document';
export { OPEN_FIELDS, openPatch, ownMarkupsOnly, type EditRule } from './ownership';
export { BOX_SHAPES, takesBoxShape, boxShapeOf, boxForTextArea, textArea } from './boxShape';
export { countMarkerOutline, flowShapeParts, hitTest, pointInPolygon, layoutText, markupSegments, markupShape, moved, circleBox, polarPoint, resizedBox, segmentPolar, TEXT_LINE_HEIGHT, textLineHeight, TEXT_PADDING, textPadding, translated, withSegment } from './geometry';
export { applySpanStyle, baseTextStyle, hasSpans, layoutRuns, lineSize, normalizeSpans, rangeHasFlag, runsWithin, shiftSpans, spansOf, styleRuns, toggleSpanFlag, type BaseTextStyle, type SpanFlag, type SpanStyle, type StyledMeasure, type TextRun, type TextSpan } from './textSpans';
export { autoFormatList, backspaceList, continueList, layoutParagraphs, parseListItem, shiftList, toggleList, type ListItem, type ListKind, type TextEdit } from './textLists';
export { arcPoints, circleThrough } from './arc';
export { addBend, anchorOf, anchorsOf, canConnect, connectorLabel, CONNECTOR_STUB, editableRoute, elbowRoute, facingSides, FLOW_SHAPES, flowShapeLabel, gluedTo, manualRoute, moveSegment, nearestSide, relinkCopies, removeSegment, routeConnector, routeHandles, routeOf } from './flowchart';
export {
  calloutAttach,
  calloutKneeForSide,
  calloutKneeIndices,
  calloutLanding,
  calloutLandingLength,
  calloutLeaders,
  calloutPoints,
  calloutRelocateKneeForTip,
  calloutSideForPoint,
  calloutStackedKnees,
  isCalloutKnee,
  isCalloutTip,
  nearestPointOnCloud,
  reattachCloudLeader,
  snapCalloutKnee,
} from './callout';
export { canOffset, eraseStroke, offsetCopies, offsetDistance, offsetPath, offsetPoints } from './offset';
export { cropImage, cropOf, imageFrame, mirrorCrop, uncropImage } from './imageCrop';
export { SNAPSHOT_SCALE_MAX, SNAPSHOT_SCALE_MIN, scaleSnapshot, snapshotScale } from './snapshotScale';
export { base64ToBytes, bytesToBase64, hasVector, mirrorVector, pictureMatrix, pictureSegments, userToShown, type Matrix as PictureMatrix } from './vectorPicture';
export { DEFAULT_STAMPS, DYNAMIC_FIELD_NAMES, fillStampFieldsNow, formatNumber, formStamp, isDynamicFieldName, refillStamp, removeFieldToken, renameFieldToken, resolveStamp, setStampField, STAMP_FIELDS, stampAspect, stampColor, stampFieldValues, stampFormColor, withFieldValues, type StampArt, type StampArtText, type StampContent, type StampDef, type StampField, type StampForm, type StampLineKind, type StampOption, type StampValues } from './stamp';
export { imageDimensions, imageStamp, imageStampName, MAX_STAMP_IMAGE_BYTES, MAX_STAMP_IMAGE_PIXELS, MAX_STAMP_IMAGE_SIDE, STAMP_IMAGE_BUDGET, STAMP_IMAGE_SIDES, stampImageSize } from './stampImage';
export { artStamp, embeddedStampDef, parseStampPdf, revuFields, textStamp, type ParsedStamp, type StampPdfText } from './stampPdf';
export { MAX_LIBRARY_STAMPS, parseStampLibrary, sanitizeStampDef, serializeStampLibrary, STAMP_LIBRARY_FORMAT, STAMP_LIBRARY_VERSION } from './stampLibrary';
export { STAMP_PIECE_KEY, stampToPdf } from './stampPdfWrite';
export {
  actionTarget,
  bookmarkPos,
  bookmarksFromLabels,
  describeAction,
  filterBookmarkRows,
  findBookmark,
  flattenBookmarks,
  indentBookmark,
  insertBookmark,
  nameBookmarksByPage,
  normalizeUrl,
  outdentBookmark,
  remapBookmarks,
  removeBookmark,
  shiftBookmark,
  styleBookmark,
  updateBookmark,
  type Bookmark,
  type BookmarkStyle,
  type FilteredBookmarkRow,
  type LinkAction,
  type Place,
  type TreePos,
} from './bookmarks';
export { markupAnchor, scaleOfMarkup, viewportAt, viewportRectFromCorners, type Viewport } from './viewports';
export { importGeoRegions, isGeoViewport, projectionOfWkt } from './geo';
export { arrowHead, drawPhotoMarks, fitPhotoSize, MAX_MARK_SIZE, MAX_PEN_POINTS, MAX_PHOTO_DATA, MAX_PHOTO_ID, MAX_PHOTO_MARKS, MAX_PHOTO_SIDE, MAX_PHOTO_TEXT, MAX_PHOTOS, MAX_TOTAL_PHOTO_DATA, movePhoto, photoCount, photoName, sanitizePhoto, sanitizePhotoMark, sanitizePhotos, withoutPhoto, withPhotoMarks, withPhotos, type MarkCanvas } from './photos';
export { attachReplies, existingMarkupFor, markupNamed, type LooseReply } from './replyAttach';
export { isSpace, spaceName, spaceOf, spacePath, spacesContaining, spaceTree } from './spaces';
export { legendRows, legendSymbol, type LegendRow } from './legend';
export {
  CELL_STYLE_KEYS,
  clampLines,
  clearTableFormats,
  formatTableCells,
  tableCellFormat,
  tableCellStyle,
  type CellFormat,
  deleteTableColumn,
  deleteTableRow,
  insertTableColumn,
  insertTableRow,
  MAX_TABLE_LINES,
  MIN_TABLE_LINE,
  mergeTableCells,
  moveTableLine,
  newTable,
  setTableCell,
  splitTableCell,
  tableCellAt,
  tableCellRect,
  tableCells,
  tableCellText,
  tableGrid,
  tableLineAt,
  tableLines,
  tableOf,
  tableRange,
  tableRegion,
  tableRegionRect,
  tableSummary,
  type TableData,
  type TableEdit,
  type TableLine,
  type TableRegion,
} from './table';
export { lineRects, markupLines, selectRange, selectWords, wordAt, type WordBox } from './textSelect';
export { align, arrangeUnits, centerOnPage, distribute, flip, matchSize, insidePolygon, insideRect, multiplyOffsets, paintedStyle, restack, scaledAbout, shapeBounds, touchesPolygon, touchesRect, type Alignment, type Axis } from './arrange';
export { BOX_OPPOSITE, dimensionText, drawMarkup, drawSelection, type LegendSource, handlePositions, labelHandles, labelMoveKnob, measurementLabel, segmentLabelHit, segmentLabels, drawnLabels, totalShown, labelHit, onImageLoad, loadMarkupImages, notifyImagesChanged, setVectorPainter, type VectorPainter, rotateHandle, textBaselineOffset, textBlockShift, textBoxLines, textMeasurer, type LineRun, type TextLine } from './render';
export { importAnnotations, isCustomNoteIcon, type ImportableAnnotation, type ImportResult } from './import';
export { markupDigest, unchangedSinceImport } from './digest';
export { DIMENSION_FONT_PX, shapeDimensionAt, shapeDimensions, withShapeDimension, type ShapeDimension, type ShapeDimensionKind } from './shapeDimensions';
export { autoSizedPoints, canAutoSize, canResizeAngle, canResizeLength, canResizeSegment, canRoundCorners, defaultCornerRadius, markupColours, recolouredStyle, resizedAngle, resizedMeasurement, resizedSegment } from './edits';
export { bluebeamColumnId, importColumns, importStatuses, statusIdOf, type PdfExtras } from './bluebeam';
export { pageAfter, planPageOps, rotatePagePoint, type PageOperation, type PagePlan } from './pages';
export { parseBtx, parsePdfObject, pdfColor, toolStyle, toolType, type RevuToolSource, type ToolChestItem, type ToolSet, type ToolSequence } from './toolchest';
export { BTX_TYPES, writeBhx, writeBlx, writeBpx, writeBtx } from './revuWrite';
export type { Dropped } from './diagnostics';
export { markupSnapPoints } from './snapPoints';
export * from './cad';
export { itemsFrom, removeCountItems, splitCount, type CountSplit } from './countSplit';
// Bounded decompression; loading it also caps pdf-lib's stream decoders (see inflateBounded.ts).
export { InflateBudget, InflateLimitError, inflateBounded, MAX_INFLATED_BYTES, PDF_DECODE_LIMIT } from './inflateBounded';
