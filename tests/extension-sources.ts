import { readdirSync, readFileSync } from "node:fs";

const root = new URL("..", import.meta.url);

export const source = (rel: string) => readFileSync(new URL(rel, root), "utf8");

export const modulesIn = (dir: "src" | "readings") =>
	readdirSync(new URL(dir, root))
		.filter((name) => name.endsWith(".ts"))
		.map((name) => `${dir}/${name}`)
		.sort();

export const sources = ["index.ts", ...modulesIn("src")];
