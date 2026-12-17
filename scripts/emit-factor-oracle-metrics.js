#!/usr/bin/env node
"use strict";

const fs = require("fs");
const { crossSectionalOracleMetrics } = require("../research/factor_tearsheet");

const path = process.argv[2];
if (!path) throw new Error("fixture path is required");
const fixture = JSON.parse(fs.readFileSync(path, "utf8"));
process.stdout.write(JSON.stringify(crossSectionalOracleMetrics(fixture.rows, fixture.quantile_count)));
