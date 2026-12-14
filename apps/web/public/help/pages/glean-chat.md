# Chat with Glean

If your company uses Glean, you can chat with it in redcolumn. Glean can read the open drawings and mark them up, with the same tools an AI client gets from the [MCP server](#mcp). Open the panel with {{Window > Glean Chat}}.

> **Note:** Sign in from the desktop app. Glean only accepts requests from its own websites, so in a web browser this works only through a proxy.

## Sign in

1. Type your company's **Glean instance**. This is usually your company's email domain without the ending, such as `acme` for `acme.com`. You can also type the full address of your Glean server.
2. Click **Sign in with Glean**. Glean opens in your web browser. Sign in there, then come back to redcolumn.
3. If your Glean admin does not let apps sign in this way, make an API token in Glean instead. It needs the **CHAT** permission, and **AGENTS** to list your agents. Paste it under **Or paste a Glean API token** and click **Use Token**.

The desktop app saves the sign-in encrypted in your user account, and the page never sees the token. A token pasted into the web version is kept only until you close the tab. **Sign Out** forgets it.

## Pick a model

Glean does not let apps choose the language model. Your Glean admin chooses it. You can choose how Glean works in the **Model** menu:

- **Auto** lets Glean choose between fast and thorough for each question.
- **Fast** answers quickly.
- **Thinking** takes longer and gives better answers.
- The older Glean assistants are also listed, while Glean still offers them.
- **Your agents** are the Glean agents you can use from chat.

## What Glean can do

Ask about the open drawings, for example "How many clouds are on page 2?" or "Put a rectangle around the title block". Glean gets the everyday tools of the MCP server's compact list. It finds the rest with `tool_search`.

- **Reading is automatic.** Tools that only look, such as listing markups or reading a page's text, run without asking.
- **Changes wait for you.** Before Glean draws, edits, or runs a command, redcolumn asks **Allow the assistant?** and shows what Glean wants to do. **Deny** tells Glean you said no. Deletes ask with the same message the MCP server shows.
- **Undo works.** Each change Glean makes is one step in {{Edit > Undo}}.
- **Glean cannot see pictures from redcolumn.** It reads text and lists instead.
- Each tool appears in the chat as a row. Click it to see what was sent and what came back.

## How it works, and its limits

Glean's chat cannot be given tools directly. So redcolumn lists its tools in your first message and asks Glean to request one in a set format. redcolumn checks each request against the tool's description, runs it, and sends the result back as the next message. If Glean's request cannot be read, redcolumn asks once more. After two bad requests, or 12 rounds of tools for one message, it stops and says so. Send another message to continue.

This depends on Glean following the instructions. A Glean agent set up to ignore them will just answer in text. Every round is one more request to Glean, and Glean limits how often you can chat, so a long task may need a pause.

**New Chat** starts over. The conversation is not saved in your Glean history.
