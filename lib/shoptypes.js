// Starter set-ups by shop type: categories, sub-categories and the options new products start with.
// The shop can change all of it afterwards.
const c = (id, name, parent) => ({ id, name, description: "", ...(parent ? { parent } : {}) });
const TYPES = {
  clothing: {
    label: "Clothing", business_type: "clothing shop",
    options: [{ name: "Size", values: ["S", "M", "L", "XL"] }, { name: "Colour", values: ["Black", "White"] }],
    categories: [c("women", "Women"), c("women-dresses", "Dresses", "women"), c("women-tops", "Tops", "women"), c("men", "Men"), c("men-shirts", "Shirts", "men"), c("men-tshirts", "T-shirts", "men"), c("kids", "Kids")],
  },
  bags: {
    label: "Bags", business_type: "bag shop",
    options: [{ name: "Colour", values: ["Black", "Brown"] }],
    categories: [c("laptop-bags", "Laptop Bags"), c("work-bags", "Work Bags"), c("side-bags", "Side Bags"), c("backpacks", "Backpacks"), c("travel-bags", "Travel Bags")],
  },
  shoes: {
    label: "Shoes", business_type: "shoe shop",
    options: [{ name: "Size", values: ["38", "39", "40", "41", "42", "43"] }, { name: "Colour", values: ["Black", "White"] }],
    categories: [c("men-shoes", "Men"), c("men-casual", "Casual", "men-shoes"), c("men-formal", "Formal", "men-shoes"), c("women-shoes", "Women"), c("women-heels", "Heels", "women-shoes"), c("women-flats", "Flats", "women-shoes"), c("sports-shoes", "Sports"), c("kids-shoes", "Kids")],
  },
  electronics: {
    label: "Electronics and accessories", business_type: "electronics shop",
    options: [{ name: "Model", values: ["Standard"] }, { name: "Colour", values: ["Black"] }],
    categories: [c("phones", "Phones"), c("phone-accessories", "Phone accessories"), c("audio", "Headphones and speakers"), c("smart-watches", "Smart watches"), c("computer", "Computer accessories")],
  },
  cosmetics: {
    label: "Cosmetics and beauty", business_type: "beauty and cosmetics shop",
    options: [{ name: "Size", values: ["50 ml", "100 ml"] }],
    categories: [c("skin-care", "Skin care"), c("hair-care", "Hair care"), c("makeup", "Makeup"), c("fragrance", "Fragrance")],
  },
  food: {
    label: "Food and groceries", business_type: "food shop",
    options: [{ name: "Size", values: ["250 g", "500 g", "1 kg"] }],
    categories: [c("snacks", "Snacks"), c("spices", "Spices"), c("drinks", "Drinks"), c("homemade", "Homemade")],
  },
  other: { label: "Something else", business_type: "online shop", options: [], categories: [c("all-products", "All products")] },
};
module.exports = { TYPES };
