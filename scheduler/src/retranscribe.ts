import { DATA_DIR } from "./config.js";
import { InvalidRecording, transcribeFile } from "./transcribe-file.js";

async function run(): Promise<void> {
  await transcribeFile(process.argv[2] ?? "", DATA_DIR, "",
    api => api.start(), new AbortController().signal, percent => console.error(percent + "%"));
}

run().catch((error: unknown) => {
  console.error(error);
  process.exitCode ||= error instanceof InvalidRecording ? 2 : 1;
});
