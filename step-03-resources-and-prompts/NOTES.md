https://learn-mcp-step-03.hamza-learn-mcp.workers.dev/mcp

# Step 03 notes

## What I built

The Stockroom notes server keeps its tools and adds the other two MCP primitives:

- **Tools** let the model take an action. `list_notes` and `get_note` read notes; `create_note` saves one; and `delete_note` removes one. Create and delete change stored data, so the client should make those actions clear to me before they happen.
- **Resources** give each saved note a read-only address, `note://{id}`. The app or I choose a resource to attach as context. A resource is not an instruction and does not summarize itself.
- **The `summarize_notes` prompt** is a reusable message template that I can choose to start a summary. Its optional `tag` is a text search hint, not a stored tag field. The prompt asks the model to find and read notes with the tools, treat their contents as untrusted data, and avoid inventing facts. A prompt provides instructions; the model still does the summarizing. Reusable procedures are often better served as Skills over MCP, which the model can load when useful (Step 10), instead of making a person choose a prompt each time.

## Testing and client observations

I deployed the server and connected to it from Claude and ChatGPT. I used synthetic notes only. The screenshots are `claude.png` and `chatgpt.png` in this folder.

- In Claude, the screenshot shows note creation, listing, an exact read-back, and a summary that stays within the note text.
- In ChatGPT, the screenshot shows note creation and listing. It shows six notes, including earlier copies of the synthetic test notes. The lower part of the response is outside the screenshot, so it does not prove the read-back or summary result.
- Both clients reached the same deployed notes store. Repeating the test created more copies; older test notes were still present. I did not delete notes during these tests.
- In MCP Inspector, I read a note through the `Stockroom sales notes` resource template. The response showed the note URI and its saved text, `Testing it`.
- In MCP Inspector, I selected `Summarize sales notes`, entered `spring price list`, and got the prepared prompt message. This confirms the server returned the prompt with the topic included. Inspector displays the instructions; it does not generate the final summary. The Claude screenshot separately shows Claude producing a summary through the notes tools, but does not prove Claude selected this MCP prompt from a menu.
- These Inspector checks confirm the server's resource read and prompt retrieval. The screenshots do not show a note being attached in Claude or ChatGPT, or either chat app selecting the prompt from its own menu. Those client-specific UI checks are not confirmed; resource and prompt controls can vary by client.
- The server asks the MCP handler to send a resource-list-changed notification after a note is created or deleted. The notification is sent to a client only when it has an open listening stream on that handler. My PowerShell requests initially returned JSON parse errors. A later `Invoke-RestMethod` create request succeeded, but I did not capture evidence that a listening client received the notification.

### Claude screenshot

![Claude test showing note creation, listing, read-back, and summary](claude.png)

### ChatGPT screenshot

![ChatGPT test showing note creation and listing](chatgpt.png)

### MCP Inspector resource read

![MCP Inspector displaying a note's resource URI and saved text](inspector-resource.png)

### MCP Inspector prompt result

![MCP Inspector displaying the summarize sales notes prompt with its topic](inspector-prompt.png)

## Practice questions

Practice: 1 D, 2 A, 3 B, 4 C, 5 D, 6 A, 7 B, 8 C, 9 D, 10 B, 11 C, 12 B, 13 A, 14 D, 15 A.

## Reflection

- **What I learned:** I learned how MCP tools, resources, and prompts give different kinds of control to the model, the app, and the user. I also learned that a client can use the notes tools without showing its resource or prompt features.
- **What was difficult and how I got past it:** The hardest part was getting the notification test request into the right JSON shape in PowerShell. I got the note-creation request working with `ConvertTo-Json` and `Invoke-RestMethod`, but I did not finish confirming the notification stream, so I stopped rather than spend more time on confusing commands.
- **What I will learn next on my own:** Next, I want to learn how authentication in Step 04 protects each person's notes, and keep learning how different clients expose MCP resources and prompts.
