import { expect, test } from "bun:test";
import { svgSize } from "./images";

const svg = (attributes: string) =>
  `<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" ${attributes}><rect/></svg>`;

test("an SVG shows at its absolute width and height", () => {
  expect(svgSize(svg('width="640" height="360px" viewBox="0 0 1280 720"'))).toEqual({
    width: 640,
    height: 360,
  });
});

test("a viewBox supplies whatever size the SVG leaves out", () => {
  expect(svgSize(svg('viewBox="0 0 1200 800"'))).toEqual({ width: 1200, height: 800 });
  expect(svgSize(svg('width="600" viewBox="0,0,1200,800"'))).toEqual({ width: 600, height: 400 });
  expect(svgSize(svg('height="200" viewBox="0 0 1200 800"'))).toEqual({ width: 300, height: 200 });
  expect(svgSize(svg('width="100%" stroke-width="4" viewBox="0 0 900 300"'))).toEqual({
    width: 900,
    height: 300,
  });
});

test("a page-sized SVG scales down to keep its proportions within the limit", () => {
  expect(svgSize(svg('viewBox="0 0 3600 6316"'))).toEqual({ width: 2335, height: 4096 });
});

test("an SVG that declares no size leaves it to the browser", () => {
  expect(svgSize(svg('width="50%"'))).toBeUndefined();
  expect(svgSize(svg('viewBox="0 0 0 0"'))).toBeUndefined();
  expect(svgSize("<html></html>")).toBeUndefined();
});
