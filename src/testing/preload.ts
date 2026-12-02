import { dropInherited } from "./inherited-env.ts";
import { memoryTemp } from "./memory-temp.ts";

dropInherited(process.env);
memoryTemp(process.env, { memory: "/dev/shm", pid: process.pid });
