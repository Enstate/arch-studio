import { expect, test } from "bun:test";
import { viewerSupportsRuntime } from "@arch/project";
import { viewerRuntimeHash } from "../src/index.ts";

test("the installed site runtime explicitly supports its reviewed predecessors", async () => {
  const current = await viewerRuntimeHash();
  for (const previous of [
    "a1cbbecda192e92105c139bcaf33ea2673b47bab61bb7e4e23c72c279c9df009",
    "d6e4b57987d06bb1c323abee253bc0bbbbffb47f8395152059d27fe32ed2412e",
    "9dd05dcfcdf28f7fbecd9c31501285e442f5d907a8bd6f0b4957c7781a65b04f",
    "3d2f4eab1837b91a0fb4aec7ca88c1d172d956962c12bed02cd67a85847de469",
    "ae5b2da9f022bd8d3f2e3bbe43a5760eb53d6ecb6dc3fee4f9c7b3dfb86f04c5",
    "f510060e49cbf9ad0dd8bd3731f2bac390fadb0d67c306805399951f2e33771f",
    "965f4dc2b58b7fae7bfcca230854b8731ffcdd03f109c8b3dbccd8abc12cd6c5",
    "0b4d696417db45abd588ea0c6806a9041e210363c47cdf50ef880433646bd7f2",
    "1d0838bcb131e259ce7cbdbb67d4d3b075e76d9cd8c18384af697598f3c951ab",
    "4df83644b7926264bd8dc2585ed16d3cf9e2b93b362ce3b68f41712238d01fb4",
    "d26ba79ff81a31651e7bc5ff3c9172999d85b98ecacaea7c655970ca5d0d245c",
    "bcf2044d3a9ecdc1b91e204e49bccecc5bd20a0325b2bb198c0d1b20da3e925c",
    "3854b01658e1aebb6f510c783fd5398fa1c2b9525ee1b96c16cc7d1389f03661",
    "5df7b415cee927487dce7dea5e1efb743d1a75b5fda7088e853da2e892bdf4b7",
    "de3c67b050403fefe07d3a9486fb3e8ce0c791a33d89f303936b00ca967b1c90",
    "6104e28e993e9c1062fb035185c4457487e1aba344eb08e4036f2b917d7f6204",
    "b877cd74cb32faf79999cca0a2a56115c0f8fad641898c008f06ec6af2ce2906",
    "9bbdf58f9b2c183f69bdd3034dbd521ea11d632b42c0ce0b8069afec74e6710c",
    "7e0436bc1b36dfca102c35f11b40a4be9a22d8c1fdbf0ea136cd06853b5445fd",
    "9347181d703461bfd63873589a89afda5a89e3a8ede79d6cba4ff13e46e22199",
  ]) {
    expect(viewerSupportsRuntime(current, current)).toBe(true);
    expect(viewerSupportsRuntime(current, previous)).toBe(true);
    expect(viewerSupportsRuntime(previous, current)).toBe(false);
    expect(viewerSupportsRuntime(current, "a".repeat(64))).toBe(false);
    expect(viewerSupportsRuntime("a".repeat(64), previous)).toBe(false);
    for (const invalid of [undefined, "", "a", "z".repeat(64)]) {
      expect(viewerSupportsRuntime(current, invalid)).toBe(false);
      expect(viewerSupportsRuntime(invalid, previous)).toBe(false);
    }
  }
});
