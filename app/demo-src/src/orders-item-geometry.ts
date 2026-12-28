import type { Mesh } from '@babylonjs/core/Meshes/mesh';

/** Babylon attaches the thin-instance world attributes to the geometry, not the mesh clone. */
export function cloneSkuMesh(source: Mesh, name: string): Mesh {
  const mesh = source.clone(name);
  // Split before creating either the fixed inventory or the dynamic cargo buffers.
  mesh.makeGeometryUnique();
  return mesh;
}
