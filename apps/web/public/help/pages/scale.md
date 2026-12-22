# Set the scale

Every page has its own scale. Until it is set, the navigation bar shows **Scale Not Set** and measurements are in paper units.

The scale controls are at the right of the navigation bar:

![The scale controls](img/scale-nav.png)

1. **Scale list** — pick a standard scale, or choose **Custom…** to open the custom scale dialog.

## Pick a standard scale

1. Go to the page.
2. Click the **Scale** list and pick the scale printed on the drawing, for example `1/4" = 1'-0"` or `1:100`.

The list offers imperial (Architectural and Engineering) or metric scales, depending on **Units** in [Preferences](#preferences) › **General** › **Units**, and preset scales show lengths, areas and volumes in the default units chosen there.

Lengths always show in the **Length** unit, areas in the **Area** unit and volumes in the **Volume** unit chosen in [Preferences](#preferences) › **Units**, whatever unit the page's scale or the file's own measurements use (for example a file from another program whose scale is in m, or that measured in mm²). Changing those preferences changes every measurement at once. Lengths show the unit's own precision (whole millimetres, 0.01 m) until you pick another under **Precision**. A page whose scale is in the other unit system (imperial while you work in metric) keeps its own units.

## Change the units and scale while measuring

When a measure tool is active, or measurements are selected, the ribbon's **Markup Format** tab has a **Units & Scale** group:

- **Units** switches between **Metric** and **Imperial**, and **Length** picks the length unit. With the Area tool active, or only area measurements selected, **Area** takes the place of **Length** and picks the unit areas are shown in (for example m²); with the Volume tool or only volume measurements, **Volume** does the same for volumes (for example m³). These are the same settings as [Preferences](#preferences) › **Units**.
- **Scale** shows the current page's scale and lists the standard scales, with **Custom…** at the end, just like the list in the navigation bar.

Changing the units rewords the page's scale in the new units. The real size of every measurement stays the same; only the wording changes (10 ft becomes 3.048 m).

## Set a custom scale

1. Click the **Scale** list and choose **Custom…**.
2. Enter the scale as it is written on the drawing, for example `1/4" = 1'-0"`, `1" = 20'` or `1:75`.
3. Under **Pages**, choose **All** to use the scale on every page, or the current page or a range.
4. Click **Apply**.

![The scale is set](img/scale-set.png)

> **Tip:** Not sure the drawing is printed to scale (for example a PDF of a scan)? [Calibrate](#calibrate) instead. It works out the scale from a dimension you know.

## Scales in saved PDFs

A saved PDF records each page's scale the way Bluebeam® Revu® does, so Revu treats the page as already scaled and doesn't ask for a scale. Measurements (lengths, polylengths, perimeters, areas, volumes, diameters, radii and angles) are saved with their label settings, and volumes with their depth, so their values stay right when Revu recalculates them.

## Other ways

- **Different scales in parts of one page** (a detail at a larger scale): see [Viewports](#viewports).
- **Many pages with different scales**: see [Apply a scale to many pages](#scale-bulk).
- **Precision** (decimal places or inch fractions), and a custom scale's units: set them in the [Measurements panel](#measurements-panel).
