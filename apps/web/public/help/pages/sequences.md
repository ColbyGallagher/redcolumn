# Bulk Sequences: chain bulk steps and run them again

A **sequence** is a list of [Bulk](#batch) commands run one after another on the same files: for example OCR, then page labels, then auto-link, then a stamp, then flatten, then download the finished copies. Save it once and run it on every new issue with one click. Choose {{Bulk > Sequences…}}.

## Make a sequence

1. Click **New**, and type a name.
2. Under **Add a step**, choose a command. Its window opens with the same options as in the Bulk menu; set them and click **Add step**.
3. Add the other steps the same way. **↑** and **↓** change the order, **Change…** opens a step's options again, and **Remove** takes it out.
4. Click **Save to Profile**. Saved sequences are part of your [profile](#profiles), on this device.

Every Bulk command can be a step, including:

- **Run Script…**: a markup [script](#scripts), kept with the step, so the sequence carries it.
- **Download Copies…**: each file with its markups, as one PDF, or one ZIP file for several. Use it as the last step to get the finished set.

A **Sign & Seal** step keeps the Digital ID and the signature's options, but never its password: you type it each time you run the sequence.

**Run** stays off, with the reason beside it, when a step needs something this device does not have (a Digital ID, stamp or seal picture, or the desktop app for a time stamp): open the step with **Change…** and choose again. A step that uses a time stamp server shows its host name in the list of steps.

## Run it

1. Tick the files, or use **Choose…** for all files, a [Set](#sets) or a File Access group. The document in front is ticked to start with.
2. Leave **Keep each file as it was as a revision before each step** ticked, so you can go back. See [Revisions](#revisions).
3. Click **Run on *n* files**.

The steps run in order, each on every file. If a step fails on a file, that file is left out of the steps after it; the other files go on. When the sequence ends, the window lists each file with ✓ or ✗ and the result of each step.

The sequence runs as one job: the jobs bar shows the step, the file, how far it has got and about how long is left. See [Long jobs](#batch). **Cancel** stops it between files. Steps already done on a file keep their changes, and the list says how far each file got.

## Share sequences

**Export…** saves the sequence in front as a `.json` file; **Export All…** saves every saved sequence in one file. **Import…** reads such a file and adds its sequences to your profile. Steps that cannot be read (for example from a newer version) are left out, and you are told how many.
