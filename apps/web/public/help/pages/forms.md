# Fill in a form

PDF forms have boxes to type in, tick boxes and lists. Fill them in right on the page.

## Fill in fields

1. With the Select tool, click in a field. Field boxes are tinted blue.
2. Type the value.

   ![Typing in a form field](img/fill-field.png)
3. Press [[Tab]] to go to the next field, or [[Enter]] to finish. [[Esc]] cancels what you typed.

Click a tick box to tick or untick it. Click a list to choose from it.

![A form with fields filled in](img/form-filled.png)

## The Forms panel

Click **Forms** on the panel rail (or {{Tools > Form > Forms Panel}}). Every field is listed in tab order, and you can fill them in from here too.

![The Forms panel](img/forms-panel.png)

| Button | Does |
|---|---|
| **Reset** | Clears every field back to its default. |
| **Export XFDF** | Saves the values in a file most PDF programs can import. |
| **Export CSV** | Saves the values for a spreadsheet. |
| **Import…** | Fills the form from XFDF, CSV or JSON data. |

> **Tip:** Need to sign the form? See [Sign with your signature](#signatures).

## Forms that check and work out values

Many permit and government forms carry small scripts, written for Adobe Acrobat, that check what you type and work out totals. redcolumn runs them:

- **Formats.** Numbers, money, percentages, dates, times, zip codes, phone numbers and social security numbers show the way the form lays them out (for example `1234.5` shows as `$1,234.50`, `5551234567` as `(555) 123-4567`). The field keeps what you typed.
- **Typing.** A field for a number only takes digits, a sign and a decimal point; a zip code or phone number field only digits. A date that does not exist is refused when you finish.
- **Checks.** A value out of the allowed range, or one the form's own check refuses, is not kept, and the form's message says why.
- **Totals.** Calculated fields are worked out again after every change, in the order the form gives. They can't be typed in.

The scripts run in a closed sandbox: they can read and change the form's values and show a message, but cannot reach anything else on your computer or the web. Anything else a script asks for (opening a web page, sending email, printing, hiding fields) is not run. The Forms panel lists those parts under **parts of the form's scripts are not run**, so you know what Acrobat would do differently.

## XFA forms

Some government forms are XFA forms (Adobe's XML forms).

- Most carry standard fields as well (a *static* XFA form). redcolumn fills those in, as most PDF programs do, and the Forms panel says it is an XFA form. When you change a value, the XFA part is taken out of the saved file, so that Acrobat shows the same values as every other program.
- A *dynamic* XFA form has only a placeholder page ("Please wait…") until Acrobat lays it out. redcolumn says so when you open it. Choose {{Tools > Form > Convert XFA Form to Pages}} (or **Convert XFA Form to Pages** in the Forms panel) to replace the placeholder with pages laid out from the form's design, with ordinary fields filled in from its data. The original stays in the document's [revisions](#revisions).

### What the conversion does

- **Repeating sections and tables.** A section that repeats (a row of a fee table, say) appears once for each row in the form's data, within the least and most the form allows, or as many times as the form starts with when there is no data. Tables keep their column widths, and a cell can span columns.
- **Pages.** Content that does not fit goes on to the next page, splitting between rows and sections. A table's header row repeats at the top of each new page when the form asks for it (its *overflow leader*), and a "continued" line at the bottom when it has one (its *trailer*). Page breaks, a different first page and each page's own header and footer are kept.
- **Scripts.** The form's scripts run once while it is converted, in JavaScript or FormCalc, as Acrobat runs them when the form opens: the *initialize* and *ready* scripts, then the calculations, then the checks. So a script can add rows, fill in values, and show or hide sections, and the converted pages show the result. Messages a script shows are shown after the conversion, as are values that fail the form's checks.
- **Totals keep working.** A calculated field becomes a calculated field in the converted form, so a total still adds up when you fill in a row. This works for the usual calculations in FormCalc (arithmetic, `Sum`, `Avg`, `Count`, `Max`, `Min`, `Round`, `Abs`, `If … then … else`, `Concat`, `Left`, `Right`, `Len` and loops) and for JavaScript calculations that read other fields by name. Other PDF programs, Acrobat included, run them too. A FormCalc division by zero gives 0, as Adobe's FormCalc reference says, rather than an error.
- **Shown and hidden.** Hidden and inactive sections are left out; invisible ones keep their space but are not drawn.
- **Text and pictures.** Text with bold and italic words, paragraphs and sizes, and PNG and JPEG pictures, are drawn as the form has them.

### What it does not do

- Sections are shown or hidden, and rows added, only while converting. In the converted form, ticking a box does not show a section, and there is no button to add a row: the converted pages are an ordinary PDF form.
- Scripts that run when you click, type or leave a field (*click*, *change*, *exit*) do not run. Display patterns (such as `$z,zz9.99`) are not applied: numbers show as plain numbers.
- Not drawn: fonts other than Helvetica, colours and fills, rounded corners and dashed lines, barcodes, GIF and other picture types, signatures (an empty box is drawn), and radio buttons (each choice becomes its own tick box).
- Not supported: right-to-left and vertical text, page numbers ("Page 2 of 5") worked out by scripts, data in a different shape than the form's sections (beyond a field's own data reference), and FormCalc's date, money, formatting and web functions, and designs that reuse parts of themselves by reference (`proto` and `use`).

[Save](#save) when you are done. The values are saved in the PDF's fields, so any PDF program can read them.
