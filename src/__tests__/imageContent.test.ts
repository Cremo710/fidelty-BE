import { describe, expect, it } from "vitest";
import sharp from "sharp";
import { checkImageContent, MAX_IMAGE_PIXELS } from "../utils/imageUpload.js";

// Il controllo legge firma e dimensioni dall'intestazione, senza decodificare l'immagine.

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** PNG valido di 1×1 pixel con l'intestazione (IHDR) riscritta per dichiarare altre dimensioni. */
async function pngDeclaring(width: number, height: number): Promise<Buffer> {
  const png = Buffer.from(
    await sharp({ create: { width: 1, height: 1, channels: 3, background: { r: 255, g: 255, b: 255 } } }).png().toBuffer(),
  );
  // firma (8) + lunghezza (4) + "IHDR" (4) → larghezza e altezza agli offset 16 e 20
  png.writeUInt32BE(width, 16);
  png.writeUInt32BE(height, 20);
  png.writeUInt32BE(crc32(png.subarray(12, 29)), 29);
  return png;
}

describe("checkImageContent", () => {
  it("accetta un'immagine normale", async () => {
    const jpeg = await sharp({ create: { width: 1200, height: 900, channels: 3, background: { r: 10, g: 20, b: 30 } } })
      .jpeg()
      .toBuffer();
    expect(await checkImageContent(jpeg)).toBeNull();
  });

  it("accetta una foto da 48 megapixel", async () => {
    expect(await checkImageContent(await pngDeclaring(8064, 6048))).toBeNull();
  });

  it("rifiuta un file piccolo che dichiara 16.000 × 16.000 pixel", async () => {
    const bomb = await pngDeclaring(16000, 16000);
    expect(bomb.length).toBeLessThan(1024);
    expect(16000 * 16000).toBeGreaterThan(MAX_IMAGE_PIXELS);
    expect(await checkImageContent(bomb)).toMatchObject({ code: "IMAGE_TOO_LARGE" });
  });

  it("rifiuta un file che non è un'immagine, qualunque MIME dichiari", async () => {
    expect(await checkImageContent(Buffer.from("<html>non sono una foto</html>"))).toMatchObject({ code: "INVALID_FILE_TYPE" });
    expect(await checkImageContent(Buffer.from("%PDF-1.7 documento"))).toMatchObject({ code: "INVALID_FILE_TYPE" });
  });

  it("rifiuta un'immagine con la firma giusta ma il contenuto rotto", async () => {
    const broken = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40)]);
    expect(await checkImageContent(broken)).toMatchObject({ code: "INVALID_FILE_TYPE" });
  });
});
