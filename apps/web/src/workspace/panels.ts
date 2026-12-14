/** The side panels' ids, kept apart from the components so plain modules and their tests can use them. */

export type LeftTab =
  | 'files'
  | 'pages'
  | 'bookmarks'
  | 'toolchest'
  | 'properties'
  | 'modify'
  | 'layers'
  | 'measurements'
  | 'spaces'
  | 'signatures'
  | 'flags'
  | 'stitching'
  | 'geospatial'
  | 'ai'
  | 'chat'
  | 'search'
  | 'forms'
  | 'sets'
  | 'sessions'
  | 'projects'
  | 'markups'
  | 'model3d'
  | 'model3dViews'
  | 'model3dSets'
  | 'model3dIssues'
  | 'model3dSheets'
  | 'model3dReview'
  | 'model3dProps'
  | 'model3dDisplay';
/** A tab of the bottom dock: the Markups list, Links, or any panel docked there. */
export type BottomTab = 'links' | LeftTab;

/** Every panel, in the order Profiles lists them. */
export const LEFT_TABS: readonly LeftTab[] = ['files', 'pages', 'bookmarks', 'toolchest', 'properties', 'modify', 'layers', 'measurements', 'spaces', 'signatures', 'flags', 'stitching', 'geospatial', 'ai', 'chat', 'search', 'forms', 'sets', 'sessions', 'projects', 'markups', 'model3d', 'model3dViews', 'model3dSets', 'model3dIssues', 'model3dSheets', 'model3dReview', 'model3dProps', 'model3dDisplay'];
