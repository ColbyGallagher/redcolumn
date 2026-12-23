# Pick Line

Traces a line that is already printed in a vector PDF and turns it into a markup. Use it to measure a wall, outline a room or follow a pipe without clicking each corner.

Pick Line only finds lines in a PDF that has vector drawing (exported from CAD or a design program). On a scan it finds nothing.

## Trace a line

1. Click **Pick Line** on the toolbar (in the **Lines** group), or find it with {{Help > Find Tools + Commands…}}.
2. Choose what it makes in **Create as**: **Line**, **Polyline**, **Arrow**, **Length**, **Polylength**, **Perimeter** or **Area**. The measuring types need a [scale](#scale). Started from the **Measure** or **Takeoff** tab, Pick Line makes a **Length** (or a **Polylength** for a chain or loop) instead of a **Line** or **Polyline**, and asks for a scale first if the page has none. A type you choose yourself is kept.
   ![Pick Line options: Create as and Select](img/pick-line-options.png)
3. Rest the pointer on a printed line. It lights up.

   ![A printed line lit up under the pointer](img/pick-line-hover.png)
4. Click to make the markup.

## Line, chain or loop

**Select** sets how much is picked:

- **Line**: the one line under the pointer.
- **Chain**: that line and every line joined end to end to it.
- **Loop**: a closed outline that contains the line.

Press [[Tab]] while hovering to change between the three without going to the toolbar.

Dashed lines are picked whole, not dash by dash, and corners of a dashed line are joined.

> **Tip:** Use **Area** with **Loop** to measure a room from the walls on the plan, then check it against [Smart Fill](#smart-fill).
