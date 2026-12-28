import { resolve } from 'node:path';
import { defineConfig } from 'vite';

export default defineConfig({
  // The Pages build is mounted below /AAMAS-Demo/demo/. Local development
  // keeps the usual root-relative URLs unless a deployment base is supplied.
  base: process.env.VITE_BASE_PATH ?? '/',
  build: {
    rollupOptions: {
      input: {
        warehouse: resolve(import.meta.dirname, 'index.html'),
        epibt: resolve(import.meta.dirname, 'epibt.html'),
        maze: resolve(import.meta.dirname, 'maze.html'),
      },
    },
  },
});
