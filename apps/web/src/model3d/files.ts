/** Telling 3D model files apart, without loading the 3D viewer (it is a separate chunk). */

/** IFC models, and the U3D and PRC files PDFs carry their 3D content in (read into meshes, then shown as IFC). */
export const MODEL_EXTENSIONS = ['.ifc', '.u3d', '.prc'];

/** For file inputs' accept attribute. */
export const MODEL_ACCEPT = MODEL_EXTENSIONS.join(',');

export function isModelFile(file: { name: string }): boolean {
  return /\.(ifc|u3d|prc)$/i.test(file.name);
}

/** A U3D or PRC file (a PDF's 3D content), as opposed to an IFC model. */
export function isMeshFile(file: { name: string }): boolean {
  return /\.(u3d|prc)$/i.test(file.name);
}
