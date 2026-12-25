export const sha256 = (value: string | NodeJS.TypedArray) => new Bun.CryptoHasher("sha256").update(value).digest("hex");
