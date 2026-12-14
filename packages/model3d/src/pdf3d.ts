/**
 * The 3D content of PDFs (U3D, and the tessellated bodies of PRC), read into plain meshes and written
 * as IFC for the viewer. No three.js or web-ifc here: the web app loads this entry on its own.
 */
import { isU3d, parseU3d } from './u3d.ts';
import { isPrc, parsePrc } from './prc.ts';
import { meshSceneToIfc } from './meshIfc.ts';
import { sceneBounds, triangleCount, type MeshScene } from './mesh.ts';

export { isU3d, parseU3d, isPrc, parsePrc, meshSceneToIfc, sceneBounds, triangleCount };
export type { Bounds, MeshPart, MeshScene, Rgba, Skipped } from './mesh.ts';

/** U3D or PRC by their first bytes, or null for anything else. */
export function format3d(bytes: Uint8Array): 'U3D' | 'PRC' | null {
  if (isU3d(bytes)) return 'U3D';
  if (isPrc(bytes)) return 'PRC';
  return null;
}

/** The meshes of a U3D or PRC file. Throws on anything else. */
export function readMeshes(bytes: Uint8Array): MeshScene {
  const format = format3d(bytes);
  if (format === 'U3D') return parseU3d(bytes);
  if (format === 'PRC') return parsePrc(bytes);
  throw new Error('Not a U3D or PRC file');
}
