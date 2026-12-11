https://learn-mcp-step-01.hamza-learn-mcp.workers.dev/mcp

# Step 01 notes

## My work and what I learned

I worked in `step-01-hello-world/` and ran the server locally with `npm run dev`. I opened MCP Inspector, added my server using Streamable HTTP and its local `/mcp` URL, connected it, and called both `greet` and `get_time`. I checked that the greeting used the name I entered and that the time tool returned the time for `Asia/Karachi`.

I then ran `npm run typecheck` and `npm test`; the typecheck passed and all eight tests passed. To publish my server, I ran `npm run deploy` from this step folder and followed Wrangler's prompts to register the `hamza-learn-mcp.workers.dev` subdomain. I learned that the deployed MCP endpoint is the Worker URL followed by `/mcp`. I checked the public endpoint and confirmed it listed both tools.

I added the deployed server to Claude Desktop and ChatGPT and asked each client to use `greet` to greet Hamza. I checked that both clients called the tool and returned a greeting. When I was unsure which Inspector option to use, I shared what I saw and followed the guidance to choose **Add manually**, select **Streamable HTTP**, and enter the server URL. This helped me understand the difference between testing a local server and testing one deployed at a public Cloudflare Worker URL, and how an MCP client discovers and calls a server's tools.

## Claude and ChatGPT test screenshots

### Claude Desktop

![Claude Desktop calling the Step 01 greet tool](claude.png)

### ChatGPT

![ChatGPT calling the Step 01 greet tool](chatgpt.png)

## Reflection

- **What I learned:** I learned how to run and test an MCP server locally with Inspector, deploy it as a Cloudflare Worker with a public `/mcp` endpoint, and connect that server to Claude Desktop and ChatGPT. I also learned how both clients can discover and call the `greet` and `get_time` tools.
- **What was difficult and how I got past it:** I was unsure which Inspector add-server option matched my remote MCP server. I compared the available options, chose **Add manually** with **Streamable HTTP**, entered the local URL, and then connected the deployed URL for public testing. I used the successful tool results and endpoint response to confirm each stage.
- **What I will learn next on my own:** I will study how to design MCP tool names, descriptions, inputs, and outputs so a model can choose the right tool and use it reliably.
