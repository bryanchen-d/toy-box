import type { WorkspaceFile } from "@files/model";
import { createFileServeUrl } from "@files/model/paths";
import { resolveFileLink } from "@files/server/functions";

// Large enough for a page-wide diagram on a high-density screen, small enough to decode quickly.
const MAX_SVG_DIMENSION = 4096;

type Size = { width: number; height: number };

/**
 * An image a Markdown file embeds by a path relative to it or by a `file:` URI, as Documint can draw
 * it. Documint fetches web images itself and decodes these with `createImageBitmap`, which can't
 * decode SVG, so an SVG arrives as a PNG of the size it declares.
 */
export async function readLinkedImage(source: WorkspaceFile, href: string): Promise<Blob | null> {
  const target = await resolveFileLink({ data: { file: source, href } });
  if (!target) return null;
  const response = await fetch(createFileServeUrl(target));
  if (!response.ok) return null;
  const image = await response.blob();
  return image.type.startsWith("image/svg+xml") ? rasterizeSvg(image) : image;
}

async function rasterizeSvg(svg: Blob): Promise<Blob | null> {
  const url = URL.createObjectURL(svg);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const { width, height } = svgSize(await svg.text()) ?? {
      width: image.naturalWidth,
      height: image.naturalHeight,
    };
    const canvas = new OffscreenCanvas(width, height);
    canvas.getContext("2d")?.drawImage(image, 0, 0, width, height);
    return await canvas.convertToBlob({ type: "image/png" });
  } catch {
    // Unparseable SVG, or one whose content taints the canvas, shows as a missing image.
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * The size an SVG declares: its absolute width and height, with its viewBox supplying whatever they
 * leave out. Browsers give an SVG that declares only a viewBox a default 150px height instead.
 */
export function svgSize(source: string): Size | undefined {
  const root = /<svg\b[^>]*>/i.exec(source)?.[0];
  if (!root) return undefined;
  const attribute = (name: string) =>
    new RegExp(`\\s${name}\\s*=\\s*["']([^"']*)["']`, "i").exec(root)?.[1];
  const width = absoluteLength(attribute("width"));
  const height = absoluteLength(attribute("height"));
  const [, , boxWidth = 0, boxHeight = 0] =
    attribute("viewBox")
      ?.trim()
      .split(/[\s,]+/)
      .map(Number) ?? [];
  if (width && height) return limited({ width, height });
  if (!(boxWidth > 0 && boxHeight > 0)) return undefined;
  if (width) return limited({ width, height: (width * boxHeight) / boxWidth });
  if (height) return limited({ width: (height * boxWidth) / boxHeight, height });
  return limited({ width: boxWidth, height: boxHeight });
}

/** A unitless or pixel length; percentages and other units depend on where the SVG is shown. */
function absoluteLength(value: string | undefined): number | undefined {
  const length = Number(/^\s*([\d.]+)\s*(?:px)?\s*$/i.exec(value ?? "")?.[1]);
  return length > 0 ? length : undefined;
}

function limited({ width, height }: Size): Size {
  const scale = Math.min(1, MAX_SVG_DIMENSION / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}
