import { defineConfig } from "vite";

export default defineConfig({
  base: "./",
  build: {
    target: "es2022",
    rollupOptions: {
      // two pages: the player (index) and the library surface (/library)
      input: { main: "index.html", library: "library.html" },
    },
  },
});
