/** @type {import('tailwindcss').Config} */
export default {
  content: ["./index.html", "./src/**/*.{js,jsx}"],
  theme: {
    extend: {
      colors: {
        shelf: {
          paper: "#f6f5ee",
          teal: "#075e59",
          ink: "#173b38",
          amber: "#d99322"
        }
      }
    }
  },
  plugins: []
};
