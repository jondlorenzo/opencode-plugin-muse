#!/usr/bin/env node
import { main } from "../dist/scripts/doctor.js";

process.exitCode = await main();
