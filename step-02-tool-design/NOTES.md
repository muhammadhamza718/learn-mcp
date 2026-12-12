https://learn-mcp-step-02.hamza-learn-mcp.workers.dev/mcp

# Step 02 notes

## My work and what I learned

I copied my Step 01 server and turned it into a notes server for Stockroom. I can list, read, create, and delete notes, which are saved in Cloudflare Workers KV so they are available across requests.

I learned that clear tool names, descriptions, and input rules help the AI choose the right tool. I also added structured results, safety hints, and useful error messages. The comparison in `tool-design-comparison.md` helped me see why specific tools are easier to use than one vague tool.

I passed the typecheck and all eight tests. In ChatGPT, I created a note about Ali at Karachi Foods, checked it in the list, read it, and deleted it. I also fixed a schema warning so the “no next page” value is described clearly for clients. That schema update still needs to be deployed.

## Claude and ChatGPT test screenshots

### Claude Desktop

![Claude Desktop testing the Step 02 notes tools](claude.png)

### ChatGPT

![ChatGPT testing the Step 02 notes tools](chatgpt.png)

## Reflection

- **What I learned:** I learned that clear tool names, descriptions, input limits, output schemas, and safety annotations help an AI client choose and use the right action. I also learned why a Worker needs shared storage such as KV for data that must survive between requests.
- **What was difficult and how I got past it:** The generated schema warning made me check how the nullable list result was represented for clients. I changed the schema representation to explicit string and null branches, then checked the typecheck and tests.
- **What I will learn next on my own:** I will learn how MCP resources and prompts differ from tools by reading Step 03's linked book lessons and official MCP documentation, then explain when each primitive is useful.
