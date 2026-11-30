import { describe, expect, test } from "bun:test"
import { Skill } from "@opencode/research-library"
import { method, of, roles, skills, sources } from "../src/skills.js"

describe("the research agents' skills", () => {
  test("every role names skills the plugin ships", () => {
    for (const agent of Object.keys(roles)) expect(of(agent).length).toBeGreaterThan(0)
    expect(of("reader").map((skill) => skill.id)).toEqual(["search-strategy", "read-and-quote"])
    expect(of("build")).toEqual([])
  })

  test("are written into the agent's instructions in full", () => {
    const text = method("reader")
    for (const skill of of("reader")) expect(text).toContain(skill.content)
    expect(text).not.toContain(skills.find((skill) => skill.id === "write-from-claims")!.content)
    expect(method("build")).toBe("")
  })

  test("are what a call's receipts pin: each skill's text as its one file", () => {
    const pins = sources("writer").map((source) => Skill.prepare(source).pin)
    const writer = skills.find((skill) => skill.id === "write-from-claims")!
    expect(pins).toEqual([Skill.prepare({ name: "write-from-claims", files: { "SKILL.md": writer.content } }).pin])
    expect(sources("build")).toEqual([])
  })
})
