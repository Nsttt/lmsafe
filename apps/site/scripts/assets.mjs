import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { openSync } from "fontkit";
import sharp from "sharp";

// Outline the site's own fonts so the card renders identically without system fonts.
const archivo = openSync(
  fileURLToPath(
    import.meta.resolve("@fontsource-variable/archivo/files/archivo-latin-standard-normal.woff2"),
  ),
);
const mono = openSync(
  fileURLToPath(
    import.meta.resolve(
      "@fontsource-variable/azeret-mono/files/azeret-mono-latin-wght-normal.woff2",
    ),
  ),
);
const title = archivo.getVariation({ wght: 790, wdth: 87 });
const caption = archivo.getVariation({ wght: 520, wdth: 94 });

function lettering(font, text, size, tracking = 0, centered = false) {
  const scale = size / font.unitsPerEm;
  const run = font.layout(text);
  let x = centered ? -run.advanceWidth / 2 : 0;
  const paths = run.glyphs.map((glyph, i) => {
    const { xOffset, yOffset, xAdvance } = run.positions[i];
    const path = `<path transform="translate(${x + xOffset} ${yOffset})" d="${glyph.path.toSVG()}"/>`;
    x += xAdvance + tracking * font.unitsPerEm;
    return path;
  });
  return `<g transform="scale(${scale} ${-scale})">${paths.join("")}</g>`;
}

function dial() {
  const ticks = Array.from(
    { length: 100 },
    (_, i) => `
    <g transform="rotate(${i * 3.6})">
      <path d="M0 -226v${i % 5 ? 15 : 31}" stroke-width="${i % 5 ? 2.8 : 5}"/>
      ${i % 10 ? "" : `<g transform="translate(0 -163)" fill="#e3b505" stroke="none">${lettering(mono.getVariation({ wght: 450 }), String(i), 24, 0, true)}</g>`}
    </g>`,
  );
  const grip = Array.from(
    { length: 80 },
    (_, i) => `<path transform="rotate(${i * 4.5})" d="M0 -136v15" stroke-width="4"/>`,
  );
  return `<g transform="translate(904 315)" fill="none" stroke="#1b1b1b">
    <circle r="250" stroke-width="3"/><circle r="238" fill="#1b1b1b"/>
    <path d="M-12 -271h24L0 -255Z" fill="#1b1b1b"/>
    <g stroke="#e3b505">
      ${ticks.join("")}
      <circle r="145" stroke-width="2"/>
      ${grip.join("")}
      <circle r="111" stroke-width="2"/>
      <circle r="60" stroke-width="23"/>
      <path d="M0 -96v38" stroke-width="23"/>
    </g>
  </g>`;
}

const card = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630">
  <rect width="1200" height="630" fill="#e3b505"/>
  <g fill="#1b1b1b">
    <g transform="translate(70 276)">${lettering(title, "LMSafe", 168, -0.04)}</g>
    <g transform="translate(70 374)">${lettering(caption, "Self-hosted archives for", 48, -0.025)}</g>
    <g transform="translate(70 428)">${lettering(caption, "Hugging Face models", 48, -0.025)}</g>
    <g transform="translate(70 482)">${lettering(caption, "and datasets.", 48, -0.025)}</g>
  </g>
  ${dial()}
</svg>`;

await mkdir("src/assets/screens", { recursive: true });
await Promise.all([
  sharp(Buffer.from(card), { density: 144 })
    .resize(1200, 630)
    .png({ palette: true })
    .toFile("public/og.png"),
  sharp("../../assets/screenshots/jobs.png")
    .extract({ left: 320, top: 160, width: 2240, height: 1072 })
    .webp({ quality: 92 })
    .toFile("src/assets/screens/jobs-queue.webp"),
  sharp("../../assets/screenshots/phone.png")
    .extract({ left: 0, top: 0, width: 1170, height: 2184 })
    .webp({ quality: 92 })
    .toFile("src/assets/screens/phone-top.webp"),
]);
