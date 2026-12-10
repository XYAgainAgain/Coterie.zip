/// <reference types="vite/client" />

/* The same API as three, plus WebGPURenderer */
declare module 'three/webgpu' {
  export * from 'three';
  export class WebGPURenderer {
    constructor(parameters?: {
      canvas?: HTMLCanvasElement;
      alpha?: boolean;
      premultipliedAlpha?: boolean;
      antialias?: boolean;
    });
    shadowMap: {
      enabled: boolean;
      type: import('three').ShadowMapType;
    };
    init(): Promise<void>;
    render(scene: import('three').Scene, camera: import('three').Camera): void;
    compileAsync(object: import('three').Object3D, camera: import('three').Camera, targetScene?: import('three').Scene | null): Promise<void>;
    setPixelRatio(value: number): void;
    setSize(width: number, height: number): void;
    setClearColor(color: number, alpha: number): void;
    setAnimationLoop(callback: ((time: number) => void) | null): void;
    dispose(): void;
  }
}
