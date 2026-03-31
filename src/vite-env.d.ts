/// <reference types="vite/client" />
/// <reference types="@webgpu/types" />

interface ImportMetaEnv {
  readonly VITE_LIBLIBAI_KEY: string;
  readonly VITE_LIBLIBAI_SECRET: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
