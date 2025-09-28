#!/usr/bin/env node

import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import fs from "fs/promises"
import path from "path"
import os from "os"
import { z } from "zod"

// Maximum number of search results to return
const SEARCH_LIMIT = 200

// Command line argument parsing
const args = process.argv.slice(2)
if (args.length === 0) {
  console.error("Usage: mcp-obsidian <vault-directory>")
  process.exit(1)
}

// Normalize all paths consistently
function normalizePath(p: string): string {
  return path.normalize(p).toLowerCase()
}

function expandHome(filepath: string): string {
  if (filepath.startsWith("~/") || filepath === "~") {
    return path.join(os.homedir(), filepath.slice(1))
  }
  return filepath
}

// Store allowed directories in normalized form
const vaultDirectories = [normalizePath(path.resolve(expandHome(args[0])))]

// Validate that all directories exist and are accessible
await Promise.all(
  args.map(async (dir) => {
    try {
      const stats = await fs.stat(dir)
      if (!stats.isDirectory()) {
        console.error(`Error: ${dir} is not a directory`)
        process.exit(1)
      }
    } catch (error) {
      console.error(`Error accessing directory ${dir}:`, error)
      process.exit(1)
    }
  })
)

// Security utilities
async function validatePath(requestedPath: string): Promise<string> {
  // Ignore hidden files/directories starting with "."
  const pathParts = requestedPath.split(path.sep)
  if (pathParts.some((part) => part.startsWith("."))) {
    throw new Error("Access denied - hidden files/directories not allowed")
  }

  const expandedPath = expandHome(requestedPath)
  const absolute = path.isAbsolute(expandedPath)
    ? path.resolve(expandedPath)
    : path.resolve(process.cwd(), expandedPath)

  const normalizedRequested = normalizePath(absolute)

  // Check if path is within allowed directories
  const isAllowed = vaultDirectories.some((dir) =>
    normalizedRequested.startsWith(dir)
  )
  if (!isAllowed) {
    throw new Error(
      `Access denied - path outside allowed directories: ${absolute} not in ${vaultDirectories.join(
        ", "
      )}`
    )
  }

  // Handle symlinks by checking their real path
  try {
    const realPath = await fs.realpath(absolute)
    const normalizedReal = normalizePath(realPath)
    const isRealPathAllowed = vaultDirectories.some((dir) =>
      normalizedReal.startsWith(dir)
    )
    if (!isRealPathAllowed) {
      throw new Error(
        "Access denied - symlink target outside allowed directories"
      )
    }
    return realPath
  } catch (error) {
    // For new files that don't exist yet, verify parent directory
    const parentDir = path.dirname(absolute)
    try {
      const realParentPath = await fs.realpath(parentDir)
      const normalizedParent = normalizePath(realParentPath)
      const isParentAllowed = vaultDirectories.some((dir) =>
        normalizedParent.startsWith(dir)
      )
      if (!isParentAllowed) {
        throw new Error(
          "Access denied - parent directory outside allowed directories"
        )
      }
      return absolute
    } catch {
      throw new Error(`Parent directory does not exist: ${parentDir}`)
    }
  }
}

// Tool schemas (input/output) for high-level McpServer
const ReadNotesInput = {
  paths: z.array(z.string()).describe("Relative paths to notes within the vault root"),
}

const ReadNotesOutput = {
  results: z
    .array(
      z.object({
        path: z.string().describe("Relative path from the vault root"),
        ok: z.boolean(),
        content: z.string().optional(),
        error: z.string().optional(),
      })
    )
    .describe("Per-note read result"),
}

const SearchNotesInput = {
  query: z.string().describe("Case-insensitive substring or regex to match note filenames"),
}

const SearchNotesOutput = {
  results: z.array(z.string()).describe("Relative paths to notes matching the query"),
  total: z.number().describe("Total number of matches (before limit)"),
}

// High-level MCP server
const mcp = new McpServer(
  { name: "mcp-obsidian", version: "1.0.0" },
  { capabilities: { tools: { listChanged: true }, resources: { listChanged: true } } }
)

/**
 * Search for notes in the allowed directories that match the query.
 * @param query - The query to search for.
 * @returns An array of relative paths to the notes (from root) that match the query.
 */
async function searchNotes(query: string): Promise<string[]> {
  const results: string[] = []

  async function search(basePath: string, currentPath: string) {
    const entries = await fs.readdir(currentPath, { withFileTypes: true })

    for (const entry of entries) {
      const fullPath = path.join(currentPath, entry.name)

      try {
        // Validate each path before processing
        await validatePath(fullPath)

        let matches = entry.name.toLowerCase().includes(query.toLowerCase())
        try {
          matches =
            matches ||
            new RegExp(query.replace(/[*]/g, ".*"), "i").test(entry.name)
        } catch {
          // Ignore invalid regex
        }

        if (entry.name.endsWith(".md") && matches) {
          // Turn into relative path
          results.push(fullPath.replace(basePath, ""))
        }

        if (entry.isDirectory()) {
          await search(basePath, fullPath)
        }
      } catch (error) {
        // Skip invalid paths during search
        continue
      }
    }
  }

  await Promise.all(vaultDirectories.map((dir) => search(dir, dir)))
  return results
}

// Tools using high-level API with structured outputs
mcp.registerTool(
  "read_notes",
  {
    description:
      "Read multiple notes by relative path from the vault root and return structured results.",
    inputSchema: ReadNotesInput,
    outputSchema: ReadNotesOutput,
  },
  async ({ paths }) => {
    const results = await Promise.all(
      paths.map(async (filePath: string) => {
        try {
          const validPath = await validatePath(
            path.join(vaultDirectories[0], filePath)
          )
          const content = await fs.readFile(validPath, "utf-8")
          return { path: filePath, ok: true, content }
        } catch (error) {
          const errorMessage = error instanceof Error ? error.message : String(error)
          return { path: filePath, ok: false, error: errorMessage }
        }
      })
    )

    const structuredContent = { results }
    return {
      content: [{ type: "text", text: `Read ${results.length} notes` }],
      structuredContent,
    }
  }
)

mcp.registerTool(
  "search_notes",
  {
    description:
      "Search notes by filename (case-insensitive substring or regex). Returns relative paths.",
    inputSchema: SearchNotesInput,
    outputSchema: SearchNotesOutput,
  },
  async ({ query }) => {
    const results = await searchNotes(query)
    const limitedResults = results.slice(0, SEARCH_LIMIT)
    const structuredContent = {
      results: limitedResults,
      total: results.length,
    }
    return {
      content: [
        {
          type: "text",
          text:
            (limitedResults.length > 0
              ? limitedResults.join("\n")
              : "No matches found") +
            (results.length > SEARCH_LIMIT
              ? `\n\n... ${results.length - SEARCH_LIMIT} more results not shown.`
              : ""),
        },
      ],
      structuredContent,
    }
  }
)

// Resources: expose notes via a URI template obsidian://{root}/{path}
const notesTemplate = new ResourceTemplate("obsidian://{root}/{path}", {
  list: async () => {
    const resources: Array<{ uri: string; name: string; mimeType?: string; description?: string }> = []
    for (let i = 0; i < vaultDirectories.length; i++) {
      const base = vaultDirectories[i]
      async function walk(currentPath: string) {
        const entries = await fs.readdir(currentPath, { withFileTypes: true })
        for (const entry of entries) {
          const fullPath = path.join(currentPath, entry.name)
          try {
            await validatePath(fullPath)
          } catch {
            continue
          }
          if (entry.isDirectory()) {
            await walk(fullPath)
            continue
          }
          if (entry.name.endsWith(".md")) {
            const rel = fullPath.replace(base, "").replace(/^\/+/, "")
            const uri = `obsidian://${i}/${encodeURIComponent(rel)}`
            resources.push({ uri, name: entry.name, mimeType: "text/markdown", description: "Obsidian note" })
          }
        }
      }
      await walk(base)
    }
    return { resources }
  },
})

mcp.resource("obsidian-note", notesTemplate, { title: "Obsidian Note" }, async (uri, variables) => {
  const rootIndex = Number(variables.root)
  if (Number.isNaN(rootIndex) || rootIndex < 0 || rootIndex >= vaultDirectories.length) {
    return { contents: [{ type: "text", uri: uri.toString(), text: "Invalid root index" }] }
  }
  const relative = decodeURIComponent(String(variables.path))
  const absolute = path.join(vaultDirectories[rootIndex], relative)
  const validPath = await validatePath(absolute)
  const text = await fs.readFile(validPath, "utf-8")
  return { contents: [{ type: "text", uri: uri.toString(), text, mimeType: "text/markdown" }] }
})

// Start server
async function runServer() {
  const transport = new StdioServerTransport()
  await mcp.connect(transport)
  console.error("MCP Obsidian Server running on stdio")
  console.error("Allowed directories:", vaultDirectories)
}

runServer().catch((error) => {
  console.error("Fatal error running server:", error)
  process.exit(1)
})
