// Child-process check that onnxruntime's CUDA provider can really run a
// model: creates a CUDA session and runs it once on a blank input.
//   <electron as node> cudaProbe.js <model.onnx> <size> <deviceId>
// Exit 0 = usable. Run by onnxDetector before it uses CUDA in its own
// process, because some broken setups pass session creation and then abort
// the whole process (SIGABRT) on the first run - e.g. a cuDNN built for
// CUDA 12 next to CUDA 13 ("Cannot load symbol cublasLtGetVersion"). Only
// a child can fail like that safely.
import * as ort from "onnxruntime-node";

const main = async (): Promise<void> => {
    const [model, rawSize, rawDevice] = process.argv.slice(2);
    const size = Number(rawSize);
    if (!model || !Number.isInteger(size) || size <= 0) throw new Error("usage: cudaProbe.js <model.onnx> <size> <deviceId>");
    const session = await ort.InferenceSession.create(model, { executionProviders: [{ name: "cuda", deviceId: Number(rawDevice) || 0 }] });
    const blank = new ort.Tensor("float32", new Float32Array(3 * size * size), [1, 3, size, size]);
    await session.run({ [session.inputNames[0]]: blank });
};

if (require.main === module) {
    main().then(
        () => process.exit(0),
        (error) => { process.stderr.write(`${(error as Error).message.split("\n")[0]}\n`); process.exit(1); },
    );
}
