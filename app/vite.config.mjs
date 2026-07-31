import { defineConfig } from "vite";

export default defineConfig({
  resolve: {
    // Use the browser Buffer package instead of Vite's Node built-in shim.
    alias: {
      buffer: "buffer/",
    },
  },
});
