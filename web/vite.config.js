import { defineConfig } from 'vite';

import { createSubtitleApiPlugin } from './server/api-plugin.mjs';

// 本機工具：host 綁 127.0.0.1，不要改成 0.0.0.0。
// API plugin 能讀寫本機字幕檔與執行 ffmpeg，對外開放等於讓別人
// 讀寫你的檔案。port 被占用時 Vite 會自動往後找，並開正確網址。
export default defineConfig({
  plugins: [createSubtitleApiPlugin()],
  server: {
    host: '127.0.0.1',
    port: 5176,
  },
  preview: {
    host: '127.0.0.1',
    port: 5176,
  },
});
