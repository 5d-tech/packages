// Bundle this adapter with PixelGUI and React 18, isolated from Ink's React.
const { createElement } = require("react");
const { Box, createRoot, setBinding } = require("@zenbu-labs/pixel/core");

module.exports = function startPixel(stream, env, failed) {
  const binding = require(process.env.AEX_PIXEL_NATIVE);
  setBinding(binding);
  const engine = new binding.PixelEngine(
    undefined,
    undefined,
    env,
    undefined,
    stream,
  );
  const root = createRoot({ engine, devtools: false, onEngineExit: failed });
  const surface = root.createSurface();
  root.flushSync(() =>
    root.render(
      createElement(Box, {
        surface,
        style: {
          width: "100%",
          height: "100%",
          opaque: true,
          background: "#ffffff",
        },
      }),
    ),
  );
  return {
    paint(event, rect, image) {
      const texture = event.texture;
      if (texture) {
        const info = texture.textureInfo;
        if (info.widgetType !== "frame") return;
        if (info.pixelFormat !== "bgra" || !info.handle.ioSurface)
          throw new Error("Pixel requires a BGRA IOSurface from Electron.");
        surface.present({
          ioSurface: info.handle.ioSurface,
          damage: info.metadata.captureUpdateRect,
        });
      } else {
        const { width, height } = image.getSize();
        if (width && height)
          surface.present({
            bgra: image.toBitmap(),
            width,
            height,
            damage: rect,
          });
      }
    },
    stop() {
      surface.close();
      root.stop();
    },
  };
};
