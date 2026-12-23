// Read-only: counts stored files that would block the unique "same content" index on blobs,
// and old items without an owner, which the app does not show to anyone.
// Run from the project root: node server/scripts/check-duplicate-blobs.js
// Uses MONGODB_URI from the environment, or from server/.env. It never writes.
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import mongoose from "mongoose";

dotenv.config({ path: path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.env") });
if (!process.env.MONGODB_URI) {
  console.error("Set MONGODB_URI first.");
  process.exit(1);
}

// Plain driver access: loading the app's models would create indexes.
const conn = await mongoose
  .createConnection(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 15000 })
  .asPromise();
try {
  const blobs = conn.collection("blobs");
  const groups = await blobs
    .aggregate(
      [
        { $match: { verified: true, sha256: { $type: "string" } } },
        { $group: { _id: { user: "$user_id", sha256: "$sha256", size: "$size" }, copies: { $sum: 1 } } },
        { $match: { copies: { $gt: 1 } } },
      ],
      { allowDiskUse: true }
    )
    .toArray();
  const extra = groups.reduce((s, g) => s + g.copies - 1, 0);
  const bytes = groups.reduce((s, g) => s + (g.copies - 1) * g._id.size, 0);
  const indexes = await blobs.indexes().catch(() => []); // no collection yet
  const built = indexes.some((i) => i.unique && i.key.sha256);

  console.log(`Database: ${conn.name} on ${conn.host}`);
  console.log(`Stored contents: ${await blobs.countDocuments()}`);
  console.log(`Unique index: ${built ? "in place" : "not built yet"}`);
  console.log(`Duplicated contents: ${groups.length} (${extra} extra copies, ${(bytes / 2 ** 20).toFixed(1)} MB)`);
  const ownerless = await conn.collection("nodes").countDocuments({ owner_id: null, id: { $ne: "root" }, deleted_at: null });
  console.log(`Items without an owner (kept, but not shown): ${ownerless}`);
  console.log(extra ? "The index cannot be built until these are resolved." : "Nothing blocks the index.");
} finally {
  await conn.close();
}
