// Starter set-ups by shop type: categories, sub-categories and the options new products start with.
// Based on the usual store categories of big e-commerce platforms, with Sri Lankan favourites added.
// The shop can change all of it afterwards.
const c = (id, name, parent) => ({ id, name, description: "", ...(parent ? { parent } : {}) });
const size = (values) => ({ name: "Size", values });
const colour = (values = ["Black", "White"]) => ({ name: "Colour", values });
const CLOTH = ["S", "M", "L", "XL"];

const TYPES = {
  clothing: {
    label: "Clothing and fashion", business_type: "clothing shop", options: [size(CLOTH), colour()],
    categories: [c("women", "Women"), c("women-dresses", "Dresses", "women"), c("women-tops", "Tops and blouses", "women"), c("women-bottoms", "Skirts and trousers", "women"),
      c("men", "Men"), c("men-shirts", "Shirts", "men"), c("men-tshirts", "T-shirts", "men"), c("men-trousers", "Trousers and jeans", "men"), c("kids", "Kids"), c("nightwear", "Nightwear")],
  },
  sarees: {
    label: "Sarees, lungi and ethnic wear", business_type: "saree and ethnic wear shop", options: [colour(["Red", "Blue", "Green"])],
    categories: [c("sarees", "Sarees"), c("sarees-silk", "Silk sarees", "sarees"), c("sarees-cotton", "Cotton sarees", "sarees"), c("osariya", "Osariya"), c("lehenga", "Lehenga and frocks"), c("sarongs", "Sarongs and lungi"), c("blouse-pieces", "Blouse pieces")],
  },
  shoes: {
    label: "Shoes", business_type: "shoe shop", options: [size(["38", "39", "40", "41", "42", "43"]), colour()],
    categories: [c("men-shoes", "Men"), c("men-casual", "Casual", "men-shoes"), c("men-formal", "Formal", "men-shoes"), c("women-shoes", "Women"), c("women-heels", "Heels", "women-shoes"), c("women-flats", "Flats", "women-shoes"), c("sports-shoes", "Sports"), c("sandals", "Sandals and slippers"), c("kids-shoes", "Kids")],
  },
  bags: {
    label: "Bags and luggage", business_type: "bag shop", options: [colour(["Black", "Brown"])],
    categories: [c("laptop-bags", "Laptop bags"), c("work-bags", "Work bags"), c("side-bags", "Side bags"), c("backpacks", "Backpacks"), c("travel-bags", "Travel bags"), c("wallets", "Wallets and purses")],
  },
  jewellery: {
    label: "Jewellery", business_type: "jewellery shop", options: [{ name: "Material", values: ["Gold plated", "Silver"] }],
    categories: [c("necklaces", "Necklaces"), c("earrings", "Earrings"), c("rings", "Rings"), c("bracelets", "Bracelets and bangles"), c("anklets", "Anklets"), c("bridal", "Bridal sets")],
  },
  watches: {
    label: "Watches and sunglasses", business_type: "watch and accessories shop", options: [colour(["Black", "Silver", "Gold"])],
    categories: [c("men-watches", "Men's watches"), c("women-watches", "Women's watches"), c("smart-watches", "Smart watches"), c("sunglasses", "Sunglasses")],
  },
  accessories: {
    label: "Fashion accessories", business_type: "fashion accessories shop", options: [colour()],
    categories: [c("belts", "Belts"), c("caps", "Caps and hats"), c("hair-accessories", "Hair accessories"), c("scarves", "Scarves and shawls"), c("socks", "Socks")],
  },
  cosmetics: {
    label: "Beauty and cosmetics", business_type: "beauty and cosmetics shop", options: [size(["50 ml", "100 ml"])],
    categories: [c("skin-care", "Skin care"), c("makeup", "Makeup"), c("hair-care", "Hair care"), c("fragrance", "Perfume"), c("nails", "Nails"), c("men-grooming", "Men's grooming")],
  },
  health: {
    label: "Health, wellness and Ayurveda", business_type: "health and wellness shop", options: [size(["100 g", "250 g"])],
    categories: [c("ayurveda", "Ayurveda and herbal"), c("supplements", "Vitamins and supplements"), c("personal-care", "Personal care"), c("medical-devices", "Health devices"), c("fitness-nutrition", "Fitness nutrition")],
  },
  baby: {
    label: "Baby and kids", business_type: "baby and kids shop", options: [size(["0-6 months", "6-12 months", "1-2 years"])],
    categories: [c("baby-clothes", "Baby clothes"), c("kids-clothes", "Kids clothes"), c("baby-care", "Baby care"), c("feeding", "Feeding"), c("school-items", "School items")],
  },
  toys: {
    label: "Toys and games", business_type: "toy shop", options: [{ name: "Age", values: ["3+", "6+", "12+"] }],
    categories: [c("educational-toys", "Educational toys"), c("dolls", "Dolls and soft toys"), c("rc-toys", "Remote control toys"), c("puzzles", "Puzzles and board games"), c("outdoor-toys", "Outdoor toys")],
  },
  phones: {
    label: "Mobile phones and accessories", business_type: "mobile phone shop", options: [{ name: "Model", values: ["Standard"] }, colour(["Black"])],
    categories: [c("phones", "Phones"), c("cases", "Covers and cases"), c("chargers", "Chargers and cables"), c("power-banks", "Power banks"), c("screen-guards", "Screen guards"), c("earphones", "Earphones")],
  },
  electronics: {
    label: "Electronics and gadgets", business_type: "electronics shop", options: [{ name: "Model", values: ["Standard"] }, colour(["Black"])],
    categories: [c("audio", "Headphones and speakers"), c("smart-home", "Smart home"), c("cameras", "Cameras"), c("tv-video", "TV and video"), c("gaming", "Gaming"), c("electric-items", "Electrical items")],
  },
  computers: {
    label: "Computers and laptops", business_type: "computer shop", options: [{ name: "Model", values: ["Standard"] }],
    categories: [c("laptops", "Laptops"), c("desktops", "Desktops"), c("components", "Parts and components"), c("computer-accessories", "Keyboards, mice and accessories"), c("networking", "Networking"), c("printers", "Printers and ink")],
  },
  appliances: {
    label: "Home appliances", business_type: "home appliances shop", options: [{ name: "Model", values: ["Standard"] }],
    categories: [c("kitchen-appliances", "Kitchen appliances"), c("fans", "Fans and coolers"), c("washing", "Washing and cleaning"), c("irons", "Irons and steamers"), c("water", "Water filters")],
  },
  home: {
    label: "Home decor and furniture", business_type: "home and furniture shop", options: [colour(["Brown", "White"])],
    categories: [c("furniture", "Furniture"), c("decor", "Decor"), c("bedding", "Bed sheets and pillows"), c("curtains", "Curtains"), c("lighting", "Lighting"), c("storage", "Storage")],
  },
  kitchen: {
    label: "Kitchen and dining", business_type: "kitchenware shop", options: [size(["Small", "Medium", "Large"])],
    categories: [c("cookware", "Pots and pans"), c("dinnerware", "Plates and dinner sets"), c("glassware", "Glasses and mugs"), c("containers", "Lunch boxes and containers"), c("kitchen-tools", "Kitchen tools")],
  },
  food: {
    label: "Food and groceries", business_type: "food shop", options: [size(["250 g", "500 g", "1 kg"])],
    categories: [c("snacks", "Snacks"), c("spices", "Spices"), c("tea-coffee", "Tea and coffee"), c("drinks", "Drinks"), c("homemade", "Homemade food"), c("rice-grains", "Rice and grains")],
  },
  cakes: {
    label: "Cakes, bakery and sweets", business_type: "cake and bakery shop", options: [size(["500 g", "1 kg", "2 kg"])],
    categories: [c("birthday-cakes", "Birthday cakes"), c("wedding-cakes", "Wedding cakes"), c("cupcakes", "Cupcakes"), c("sweets", "Sweets and kavum"), c("chocolates", "Chocolates")],
  },
  gifts: {
    label: "Flowers and gifts", business_type: "gift shop", options: [size(["Small", "Large"])],
    categories: [c("flowers", "Flowers"), c("gift-boxes", "Gift boxes and hampers"), c("personalised", "Personalised gifts"), c("cards", "Cards and wrapping"), c("balloons", "Balloons and party items")],
  },
  books: {
    label: "Books and stationery", business_type: "book and stationery shop", options: [],
    categories: [c("books", "Books"), c("school-books", "School and exam books"), c("stationery", "Stationery"), c("art-supplies", "Art supplies"), c("office-supplies", "Office supplies")],
  },
  crafts: {
    label: "Handmade and crafts", business_type: "handmade crafts shop", options: [colour(["Natural"])],
    categories: [c("handloom", "Handloom"), c("batik", "Batik"), c("wood-crafts", "Wood crafts"), c("brass", "Brass and metal"), c("craft-supplies", "Craft supplies")],
  },
  sports: {
    label: "Sports and fitness", business_type: "sports shop", options: [size(CLOTH)],
    categories: [c("cricket", "Cricket"), c("gym", "Gym and fitness"), c("sportswear", "Sportswear"), c("cycling", "Cycling"), c("outdoor", "Camping and outdoor")],
  },
  pets: {
    label: "Pet supplies", business_type: "pet shop", options: [size(["1 kg", "3 kg"])],
    categories: [c("dog", "Dogs"), c("cat", "Cats"), c("fish", "Fish and aquarium"), c("birds", "Birds"), c("pet-accessories", "Pet accessories")],
  },
  auto: {
    label: "Vehicle parts and accessories", business_type: "vehicle parts shop", options: [{ name: "Model", values: ["Universal"] }],
    categories: [c("car-accessories", "Car accessories"), c("bike-accessories", "Motorbike accessories"), c("spare-parts", "Spare parts"), c("car-care", "Car care"), c("helmets", "Helmets")],
  },
  hardware: {
    label: "Hardware and tools", business_type: "hardware shop", options: [size(["Small", "Medium", "Large"])],
    categories: [c("tools", "Hand tools"), c("power-tools", "Power tools"), c("electrical", "Electrical"), c("plumbing", "Plumbing"), c("garden", "Garden")],
  },
  plants: {
    label: "Plants and gardening", business_type: "plant shop", options: [size(["Small", "Medium", "Large"])],
    categories: [c("indoor-plants", "Indoor plants"), c("outdoor-plants", "Outdoor plants"), c("pots", "Pots"), c("seeds", "Seeds"), c("fertiliser", "Fertiliser and soil")],
  },
  digital: {
    label: "Digital products and services", business_type: "digital products shop", options: [],
    categories: [c("courses", "Courses and classes"), c("subscriptions", "Subscriptions"), c("design-services", "Design services"), c("gift-cards", "Gift cards"), c("repairs", "Repairs and services")],
  },
  other: { label: "Something else", business_type: "online shop", options: [], categories: [c("all-products", "All products")] },
};
module.exports = { TYPES };
