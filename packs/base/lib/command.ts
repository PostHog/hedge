/** The exit code of a check that cannot tell, such as a probe that could not read what it looks for. */
export const cannotTell = 3;

/** Exits with the command's code, or prints its error and exits failed, which is 1 unless the command is a probe that then cannot tell. */
export async function runCommand(command: () => number | Promise<number>, label = "hedge", failed = 1): Promise<never> {
  try {
    process.exit(await command());
  } catch (error) {
    console.error(`${label}: ${(error as Error).message}`);
    process.exit(failed);
  }
}

export function stdoutPrinter() {
  const sink = Bun.stdout.writer();
  let pending: Promise<void> = Promise.resolve();
  let readerGone = false;
  const guarded = async (step: () => unknown) => {
    if (readerGone) return;
    try {
      await step();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EPIPE") throw error;
      readerGone = true;
    }
  };
  return {
    print: (text: string) => { pending = pending.then(() => guarded(() => sink.write(text))); },
    written: () => pending.then(() => guarded(async () => { await sink.flush(); await sink.end(); })),
  };
}

/** The exit code for a failure of a mode: a left probe that fails cannot tell what is still here. */
export const failedExit = (mode: string | undefined) => (mode === "left" ? cannotTell : 1);
